#!/usr/bin/env python3
"""Import finished Terra runs as resumable conversations with durable workspaces.

Input is an explicit JSON list of {dir, title, note, root?}. The optional root is
an exact room ID or its unique prefix. The optional order sets the display
rank on first import. Do not open the app during the import.
"""
import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import uuid

def require(test, reason):
    if not test:
        raise ValueError(reason)

def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))

def identifier(value):
    require(str(uuid.UUID(value)) == value, 'Invalid ID')
    return value

@contextlib.contextmanager
def exclusive(base):
    with (base / 'terra.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield

def get_state(db):
    row = db.execute('SELECT data FROM app WHERE id=1').fetchone()
    return json.loads(row[0]) if row else {}

def keep_file(src, dst, key, source, target):
    identifier(key)
    meta, = src.execute('SELECT meta FROM media WHERE id=?', (key,)).fetchone()
    info = json.loads(meta)
    ext = {'image/png':'png','image/webp':'webp','image/jpeg':'jpg','image/gif':'gif','text/html':'html'}[info['mime']]
    name = f'{key}.{ext}'
    a, b = source/'attachments'/name, target/'attachments'/name
    require(info['id']==key and not a.is_symlink() and a.stat().st_size==info['size'], 'Invalid attachment')
    require(not b.is_symlink(), 'Unexpected symlink in attachment store')
    if b.exists():
        require(a.read_bytes()==b.read_bytes(), 'Existing attachment differs')
    else:
        with a.open('rb') as i, b.open('xb') as out:
            shutil.copyfileobj(i, out)
    known=dst.execute('SELECT meta FROM media WHERE id=?',(key,)).fetchone()
    if known:
        require(json.loads(known[0])==info,'Attachment metadata differs')
    else:
        dst.execute('INSERT INTO media(id,meta) VALUES(?,?)',(key,meta))

def persist_workdir(room, folder, target):
    """Relocate only our disposable fixture directory. Never copy the user's project."""
    if '@' in room.get('source',''):
        return
    work=folder/'work'
    actual=Path(room['cwd']).resolve()
    if actual.parent==folder/'state'/'workspaces' and actual.name.startswith('run-'):
        work=actual
    if not work.is_dir() or work.is_symlink() or actual!=work:
        return
    workspace=target/'workspaces'
    workspace.mkdir(exist_ok=True,mode=0o700)
    require(not workspace.is_symlink(), 'Invalid workspace directory')
    dest=workspace/('run-'+uuid.uuid5(uuid.NAMESPACE_URL,work.as_uri()).hex[:16])
    require(not dest.is_symlink(), 'Invalid workspace')
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=workspace) as tmp:
            def ignore_links(path,names):
                return [name for name in names if (Path(path)/name).is_symlink()]
            source=Path(tmp)/'work'
            shutil.copytree(work,source,ignore=ignore_links)
            source.chmod(0o700)
            source.rename(dest)
    require(dest.is_dir(),'Missing work directory')
    room['cwd']=str(dest)

def prepare_room(room, original, folder, target):
    # Existing parameter values on individual messages remain their true historical values.
    # The test harness's low-effort overrides must not become the user's defaults.
    if not room.get('continued') and room.get('cwd')==original.get('cwd'):
        persist_workdir(room,folder,target)
        if not room.get('parent') and room.get('settings')==original.get('settings'):
            room['settings']={'model':'','effort':'','fast':None}

def import_one(item, target, db, state):
    folder = Path(item['dir']).resolve()
    require((folder/'.terra-test').is_file() or folder.name.startswith('terra-native-'), 'Only Terra test runs can be imported')
    require(not (folder/'.load-test').exists(), 'Synthetic runs cannot be imported')
    source = folder / 'state'
    require(source != target, 'Source and destination must differ')
    with exclusive(source), contextlib.closing(sqlite3.connect((source/'terra.sqlite3').as_uri()+'?mode=ro',uri=True)) as src:
        s = get_state(src)
        candidates = [r for r in s['rooms'].values() if not r['parent'] and r['thread'] and r['id'].startswith(item.get('root',''))]
        require(len(candidates)==1, 'Select a unique, finished main room in '+str(folder))
        root = candidates[0]['id']
        group = {root}
        while True:
            children = {k for k,r in s['rooms'].items() if r['parent'] in group}
            if children<=group:
                break
            group.update(children)
        if root in state['rooms']:
            require(all(state['rooms'].get(k,{}).get('record') for k in group),'Would replace a live room')
            for key in group:
                state['rooms'][key]['sessionKind']='debug'
                prepare_room(state['rooms'][key],s['rooms'][key],folder,target)
            print('Already preserved',item['title'])
            return root
        require(not any(x['room'] in group for x in s.get('outbox',[])+s.get('reports',[])),'Pending deliveries')
        files = set()
        for key in group:
            r = s['rooms'][identifier(key)]
            require(key not in state['rooms'] and key==r['id'],'Duplicate room')
            require(not r.get('active') and r['state'] in {'done','interrupted','failed'},'Finish the run before importing it')
            require(not any(r['thread'] and h.get('source')==r['source'] and h.get('thread')==r['thread'] for h in state['rooms'].values()),'This CLI thread is already bound to another room')
            # A source fixture can itself have tested a restart and continuation.
            # At its destination this is still a first import. Always relocate
            # its work directory together with the children's on the first pass.
            r['continued']=False
            prepare_room(r,dict(r),folder,target)
            # A Windows path belongs to the authenticated remote account. The
            # desktop revalidates it before reading. Do not resolve it on macOS.
            remote_path=r.get('watchPath','') if '@' in r['source'] else ''
            r.update(sessionKind='debug', record=item['note'], unread=False, pinned=False, watch=False, watchNext=0, watchPath=remote_path, watchStamp=0, draft='')
            if key==root:
                r['title']=item['title']
                r['recordOrder']=item['order']
            state['rooms'][key]=r
        for kind in ['jobs','timers','monitors']:
            for key, entry in s.get(kind,{}).items():
                if entry['room'] not in group:
                    continue
                require(key not in state[kind] and identifier(key)==entry['id'],'Duplicate task')
                require(entry.get('state') not in ('running','stopping') and not entry.get('enabled'),'Active task')
                state[kind][key]=entry
        n=0
        for room,mid,raw in src.execute('SELECT room,mid,data FROM messages ORDER BY seq'):
            if room not in group:
                continue
            msg=json.loads(raw)
            require(msg['room']==room and msg['id']==mid,'Message ID mismatch')
            if msg.get('file'):
                files.add(msg['file']['id'])
            db.execute('INSERT INTO messages(room,mid,data) VALUES(?,?,?)',(room,mid,raw))
            n+=1
        for key in files:
            keep_file(src,db,key,source,target)
        print(item['title'],len(group),'rooms',n,'messages',len(files),'attachments')
        return root

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest',type=Path)
    parser.add_argument('--to',type=Path,required=True)
    parser.add_argument('--focus-first',action='store_true')
    parser.add_argument('--reorder',action='store_true',help='Use manifest order for already archived runs as well')
    args=parser.parse_args()
    os.umask(0o077)
    target=args.to.resolve()
    path=target/'terra.sqlite3'
    require(path.is_file() and not path.is_symlink(),'Initialize the target with Terra first')
    runs=json.loads(args.manifest.read_text(encoding='utf8'))
    require(runs,'No runs')
    with exclusive(target),contextlib.closing(sqlite3.connect(path)) as db:
        require(db.execute('PRAGMA quick_check').fetchone()==('ok',),'Database integrity check failed')
        state=get_state(db)
        for key in ['rooms','jobs','monitors','timers']:
            state.setdefault(key,{})
        require(not any(r.get('active') for r in state['rooms'].values()),'Live session, retry after it finishes')
        backup=target/('before-acceptance-'+uuid.uuid4().hex[:10]+'.sqlite3')
        with contextlib.closing(sqlite3.connect(backup)) as copy:
            db.backup(copy)
        print('Saved',backup)
        with db:
            db.execute('BEGIN IMMEDIATE')
            first=None
            for i,item in enumerate(runs):
                item.setdefault('order',i+1)
                require(type(item['order']) is int and 0<=item['order']<=4294967295, 'Invalid record order')
                key=import_one(item,target,db,state)
                if args.reorder:
                    state['rooms'][key]['recordOrder']=item['order']
                first=first or key
            if args.focus_first:
                state['debugSelected']=first
            db.execute('UPDATE app SET data=? WHERE id=1',(encode(state),))
            require(db.execute('PRAGMA quick_check').fetchone()==('ok',),'Import integrity check failed')
if __name__=='__main__':
    main()
