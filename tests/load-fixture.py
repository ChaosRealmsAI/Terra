"""Synthetic load only. This directory must never be used for acceptance imports."""
import json
from pathlib import Path
import sqlite3
import sys
import time
import uuid

base=Path(sys.argv[1])
assert (base/'.terra-test').is_file() and (base/'.load-test').is_file()
db=sqlite3.connect(base/'state'/'terra.sqlite3')
uid=lambda: str(uuid.uuid4())
stamp=int(time.time()*1000)
root=uid()
def room(id,parent=''):
    return dict(id=id,parent=parent,title='压力测试',source='codex',thread=uid(),cwd=str(base),session=uid(),record='仅压测',turnCount=1,state='done',created=stamp,at=stamp)
s=dict(rooms={root:room(root)},selected=root,jobs={},monitors={},timers={})
for i in range(500):
    rid=uid()
    s['rooms'][rid]=dict(room(rid,root),title=f'子会话 {i}',at=stamp-i)
for i in range(250):
    task=uid()
    s['jobs'][task]=dict(id=task,room=root,title='命令 '+str(i),state='done',started=stamp-i-2,ended=stamp-i,output='x'*3200,command=['echo','ok'])
    key=uid()
    s['monitors'][key]=dict(id=key,room=root,title='监控 '+str(i),state='done',started=stamp-i-1,ended=stamp-i,command=['echo','ok'],cwd=str(base),events=0,batches=0)
    if i==0:
        monitor=key
        s['monitors'][key].update(events=10000,batches=10000)
    key=uid()
    s['timers'][key]=dict(id=key,title='计时 '+str(i),room=root,target=root,start=stamp-i,prompt='x'*6000,enabled=False,cancelled=stamp)
with db:
    db.execute('UPDATE app SET data=? WHERE id=1',[json.dumps(s)])
    for i in range(10000):
        mid=uid()
        event=dict(id=mid,room=root,role='event',status='read',at=stamp-10000+i,kind='monitor',link=monitor,text=f'记录 {i}',detail=f'line-{i} '+'x'*256)
        db.execute('INSERT INTO messages(room,mid,data) VALUES(?,?,?)',(root,mid,json.dumps(event)))
    child=list(s['rooms'])[1]
    task,turn,receipt=uid(),uid(),uid()
    item=dict(id=receipt,room=root,role='event',kind='done',text='前一项复核已完成',link=child,dispatchId=task,at=stamp,status='read',
              notification=dict(type='ai',task_id=task,turn_id=turn,source='codex',notification_id=receipt))
    db.execute('INSERT INTO messages(room,mid,data) VALUES(?,?,?)',(root,receipt,json.dumps(item)))
    for i in range(1200):
        mid=uid()
        m=dict(id=mid,room=child,role='ai',kind='final_answer',at=stamp-1200+i,text=f'### 记录 {i}\n**输出** '+str(i)+'\n- 运行结束')
        if i==397:
            m.update(role='me',kind='dispatch',turn=turn,dispatchId=task,status='read',text='复核第 397 项')
        if i==398:
            m.update(turn=turn)
        db.execute('INSERT INTO messages(room,mid,data) VALUES(?,?,?)',(child,mid,json.dumps(m)))
db.close()
