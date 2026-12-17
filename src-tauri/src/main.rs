mod application;
mod tray;

fn main() {
    application::run(application::build(None));
}
