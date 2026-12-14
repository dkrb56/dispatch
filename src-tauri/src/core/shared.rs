//! Shared reads (ticket the-host-starts-no-read-of-its-own-for-a): the requests for one project that
//! wait while a read of that project runs get one read together, and each of them gets its reply.
//!
//! The rule: a request joins the group of its project that waits for the gate (the lock of the
//! read), or makes a new group and leads it. The leader takes the gate, takes its group out of the
//! map and then reads, so each member arrived before the read began: no reply is older than its
//! request. A request that arrives during a read joins or makes the next group, so two requests at
//! one moment still cost two reads; three or more cost two. The map holds a group only until its
//! read begins, and only the members hold the reply: it leaves the memory with the last of them.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};

use serde::{Serialize, Serializer};

/// A reply that several requests share. It serializes as its content and gives read access to it.
pub struct Shared<T>(Arc<Kept<T>>);

/// The content of a `Shared`, and its JSON text once a request asked for it (ticket
/// the-host-stays-under-2-percent-of-one): the text lives as long as the content.
struct Kept<T> {
    value: T,
    text: OnceLock<Result<Arc<str>, String>>,
}

impl<T> Shared<T> {
    /// A reply to share: the caller can keep it and give it to later requests with no copy (ticket
    /// the-host-learns-of-a-change-from-the).
    pub fn new(value: T) -> Shared<T> {
        Shared(Arc::new(Kept { value, text: OnceLock::new() }))
    }
}

impl<T: Serialize> Shared<T> {
    /// The JSON text of the content, built at the first call only (ticket
    /// the-host-stays-under-2-percent-of-one): each later request of a kept reply sends the same
    /// text and builds none.
    pub fn text(&self) -> Result<Arc<str>, String> {
        self.0.text.get_or_init(|| serde_json::to_string(&self.0.value).map(Arc::from).map_err(|e| e.to_string())).clone()
    }
}

impl<T> Clone for Shared<T> {
    fn clone(&self) -> Shared<T> {
        Shared(self.0.clone())
    }
}

impl<T> std::ops::Deref for Shared<T> {
    type Target = T;

    fn deref(&self) -> &T {
        &self.0.value
    }
}

impl<T: Serialize> Serialize for Shared<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.value.serialize(serializer)
    }
}

/// The end of the read of a group.
enum End<T> {
    /// The read did not end yet.
    Open,
    /// The result of the read, for each member: the same `Shared`, with its text.
    Read(Result<Shared<T>, String>),
    /// The leader left with no result (its read panicked): each member asks again.
    Left,
}

/// The requests that wait for one read.
struct Group<T> {
    end: Mutex<End<T>>,
    ended: Condvar,
}

impl<T> Group<T> {
    fn new() -> Group<T> {
        Group { end: Mutex::new(End::Open), ended: Condvar::new() }
    }

    fn finish(&self, end: End<T>) {
        *lock(&self.end) = end;
        self.ended.notify_all();
    }

    /// Waits for the end of the read: its result, or `None` when the leader left with none.
    fn wait(&self) -> Option<Result<Shared<T>, String>> {
        let mut end = lock(&self.end);
        loop {
            match &*end {
                End::Open => end = self.ended.wait(end).unwrap_or_else(PoisonError::into_inner),
                End::Read(result) => return Some(result.clone()),
                End::Left => return None,
            }
        }
    }
}

/// The group of a root in the map, and the number of its requests (the leader too).
struct Waiting<T> {
    group: Arc<Group<T>>,
    members: usize,
}

/// The shared reads of one kind: per project root, the group that waits for the next read.
pub struct Reads<T> {
    waiting: Mutex<BTreeMap<PathBuf, Waiting<T>>>,
}

impl<T> Reads<T> {
    pub const fn new() -> Reads<T> {
        Reads { waiting: Mutex::new(BTreeMap::new()) }
    }

    /// The reply of `read` for a request for the project at `root`. `gate` is the lock of the reads
    /// of the project: a read runs while it is held. The requests that wait for the gate share the
    /// next read; `read` runs only when this request leads its group.
    pub fn share(&self, root: &Path, gate: &Mutex<()>, read: impl FnOnce() -> Result<T, String>) -> Result<Shared<T>, String> {
        self.share_kept(root, gate, || read().map(Shared::new))
    }

    /// As `share`, for a read that gives the shared reply itself (ticket
    /// the-host-learns-of-a-change-from-the): a reply that the caller keeps goes to each member with
    /// no copy. It still goes through the gate, so no reply is older than its request.
    pub fn share_kept(&self, root: &Path, gate: &Mutex<()>, read: impl FnOnce() -> Result<Shared<T>, String>) -> Result<Shared<T>, String> {
        loop {
            let (group, leader) = self.join(root);
            if leader {
                return self.lead(root, gate, &group, read);
            }
            if let Some(result) = group.wait() {
                return result;
            }
            // The leader left with no result: the request asks again.
        }
    }

    /// Joins the waiting group of `root`, or makes it; `true` when this request leads it.
    fn join(&self, root: &Path) -> (Arc<Group<T>>, bool) {
        let mut waiting = lock(&self.waiting);
        if let Some(entry) = waiting.get_mut(root) {
            entry.members += 1;
            return (entry.group.clone(), false);
        }
        let group = Arc::new(Group::new());
        waiting.insert(root.to_path_buf(), Waiting { group: group.clone(), members: 1 });
        (group, true)
    }

    fn lead(&self, root: &Path, gate: &Mutex<()>, group: &Arc<Group<T>>, read: impl FnOnce() -> Result<Shared<T>, String>) -> Result<Shared<T>, String> {
        let leave = Leave { reads: self, root, group };
        let _held = gate.lock().unwrap_or_else(PoisonError::into_inner);
        // From here on a request goes into a newer group: each member of this one came before the read.
        self.take(root, group);
        let result = read();
        group.finish(End::Read(result.clone()));
        std::mem::forget(leave);
        result
    }

    /// Takes `group` out of the map, when it is still there.
    fn take(&self, root: &Path, group: &Arc<Group<T>>) {
        let mut waiting = lock(&self.waiting);
        if waiting.get(root).is_some_and(|entry| Arc::ptr_eq(&entry.group, group)) {
            waiting.remove(root);
        }
    }

    /// The number of requests in the group of `root` that waits for the gate, 0 without one. For
    /// the tests.
    pub fn waiting(&self, root: &Path) -> usize {
        lock(&self.waiting).get(root).map_or(0, |entry| entry.members)
    }
}

/// A leader that ends with no result (its read panicked) takes its group out of the map and marks
/// it as left, so no member waits for ever. A leader with a result forgets this guard.
struct Leave<'a, T> {
    reads: &'a Reads<T>,
    root: &'a Path,
    group: &'a Arc<Group<T>>,
}

impl<T> Drop for Leave<'_, T> {
    fn drop(&mut self) {
        self.reads.take(self.root, self.group);
        self.group.finish(End::Left);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
    use std::thread;
    use std::time::{Duration, Instant};

    /// No test waits longer than this for a request.
    const LIMIT: Duration = Duration::from_secs(10);

    type Reply<T> = Result<Shared<T>, String>;

    /// Starts a request for `root` in its own thread. Its reply comes through the channel; a thread
    /// that panics closes the channel.
    fn request<T: Send + Sync + 'static>(
        reads: &'static Reads<T>,
        root: &str,
        gate: &Arc<Mutex<()>>,
        read: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Receiver<Reply<T>> {
        let (sender, receiver) = mpsc::channel();
        let (root, gate) = (PathBuf::from(root), gate.clone());
        thread::spawn(move || {
            let _ = sender.send(reads.share(&root, &gate, read));
        });
        receiver
    }

    fn reply<T>(receiver: &Receiver<Reply<T>>) -> Reply<T> {
        receiver.recv_timeout(LIMIT).expect("a request got no reply in 10 s")
    }

    /// Waits until `test` holds; fails after 10 s.
    fn until(what: &str, test: impl Fn() -> bool) {
        let start = Instant::now();
        while !test() {
            assert!(start.elapsed() < LIMIT, "not in 10 s: {what}");
            thread::sleep(Duration::from_millis(2));
        }
    }

    /// A read that counts: its reply is its number.
    fn counted(count: &Arc<AtomicUsize>) -> impl FnOnce() -> Result<usize, String> + Send + 'static {
        let count = count.clone();
        move || Ok(count.fetch_add(1, SeqCst) + 1)
    }

    #[test]
    fn requests_during_a_read_share_one_next_read() {
        static READS: Reads<usize> = Reads::new();
        let root = Path::new("p");
        let gate = Arc::new(Mutex::new(()));
        let count = Arc::new(AtomicUsize::new(0));
        // The test holds the gate: a read of the project runs.
        let running = gate.lock().unwrap();
        let requests: Vec<_> = (0..4).map(|_| request(&READS, "p", &gate, counted(&count))).collect();
        until("four requests wait", || READS.waiting(root) == 4);
        drop(running);
        let replies: Vec<Shared<usize>> = requests.iter().map(|request| reply(request).unwrap()).collect();
        assert_eq!(count.load(SeqCst), 1, "one read for the four requests");
        assert!(replies.iter().all(|other| Arc::ptr_eq(&other.0, &replies[0].0)), "one reply for the four requests");
        assert_eq!(*replies[0], 1);
        assert_eq!(READS.waiting(root), 0);
    }

    #[test]
    fn a_request_after_the_start_of_a_read_gets_a_newer_read() {
        static READS: Reads<usize> = Reads::new();
        let root = Path::new("p");
        let gate = Arc::new(Mutex::new(()));
        let count = Arc::new(AtomicUsize::new(0));
        // The first read goes on until the test lets it end.
        let hold = Arc::new(Mutex::new(()));
        let holding = hold.lock().unwrap();
        let slow = {
            let (count, hold) = (count.clone(), hold.clone());
            move || {
                let number = count.fetch_add(1, SeqCst) + 1;
                drop(hold.lock());
                Ok(number)
            }
        };
        let first = request(&READS, "p", &gate, slow);
        until("the first read began", || count.load(SeqCst) == 1);
        assert_eq!(READS.waiting(root), 0, "the group left the map when its read began");
        let second = request(&READS, "p", &gate, counted(&count));
        until("the second request waits", || READS.waiting(root) == 1);
        drop(holding);
        let (first, second) = (reply(&first).unwrap(), reply(&second).unwrap());
        assert_eq!((*first, *second, count.load(SeqCst)), (1, 2, 2));
    }

    #[test]
    fn one_request_alone_makes_one_read() {
        static READS: Reads<usize> = Reads::new();
        let root = Path::new("p");
        let gate = Mutex::new(());
        let count = Arc::new(AtomicUsize::new(0));
        let first = READS.share(root, &gate, counted(&count)).unwrap();
        assert_eq!((*first, count.load(SeqCst), READS.waiting(root)), (1, 1, 0));
        // A request after the end of that read gets a read of its own.
        let second = READS.share(root, &gate, counted(&count)).unwrap();
        assert_eq!((*second, count.load(SeqCst)), (2, 2));
    }

    #[test]
    fn two_projects_share_no_read() {
        static READS: Reads<String> = Reads::new();
        let (gate_a, gate_b) = (Arc::new(Mutex::new(())), Arc::new(Mutex::new(())));
        let count = Arc::new(AtomicUsize::new(0));
        let named = |name: &'static str| {
            let count = count.clone();
            move || {
                count.fetch_add(1, SeqCst);
                Ok(name.to_string())
            }
        };
        let running = (gate_a.lock().unwrap(), gate_b.lock().unwrap());
        let a: Vec<_> = (0..2).map(|_| request(&READS, "a", &gate_a, named("a"))).collect();
        let b: Vec<_> = (0..2).map(|_| request(&READS, "b", &gate_b, named("b"))).collect();
        until("two requests wait for each project", || READS.waiting(Path::new("a")) == 2 && READS.waiting(Path::new("b")) == 2);
        drop(running);
        let a: Vec<Shared<String>> = a.iter().map(|request| reply(request).unwrap()).collect();
        let b: Vec<Shared<String>> = b.iter().map(|request| reply(request).unwrap()).collect();
        assert_eq!(count.load(SeqCst), 2, "one read for each project");
        assert!(Arc::ptr_eq(&a[0].0, &a[1].0) && Arc::ptr_eq(&b[0].0, &b[1].0));
        assert_eq!((a[0].as_str(), b[0].as_str()), ("a", "b"));
    }

    #[test]
    fn an_error_reaches_each_member() {
        static READS: Reads<usize> = Reads::new();
        let gate = Arc::new(Mutex::new(()));
        let count = Arc::new(AtomicUsize::new(0));
        let broken = || {
            let count = count.clone();
            move || {
                count.fetch_add(1, SeqCst);
                Err::<usize, String>("the read broke".to_string())
            }
        };
        let running = gate.lock().unwrap();
        let requests: Vec<_> = (0..3).map(|_| request(&READS, "p", &gate, broken())).collect();
        until("three requests wait", || READS.waiting(Path::new("p")) == 3);
        drop(running);
        for request in &requests {
            assert_eq!(reply(request).err().as_deref(), Some("the read broke"));
        }
        assert_eq!(count.load(SeqCst), 1);
    }

    /// Ticket the-host-stays-under-2-percent-of-one: the text of a shared reply is built at the first
    /// request only, each member of a group gets the same text, and it equals the text of the JSON
    /// tree of the value.
    #[test]
    fn kept_text_is_built_once_and_equals_the_value_text() {
        static READS: Reads<BTreeMap<String, Vec<String>>> = Reads::new();
        let value = || BTreeMap::from([("tasks".to_string(), vec!["Ein Bär «x»".to_string(), "a\"b\\c\n\u{1}".to_string()]), ("empty".to_string(), vec![])]);
        let gate = Arc::new(Mutex::new(()));
        let running = gate.lock().unwrap();
        let requests: Vec<_> = (0..2).map(|_| request(&READS, "p", &gate, move || Ok(value()))).collect();
        until("two requests wait", || READS.waiting(Path::new("p")) == 2);
        drop(running);
        let replies: Vec<Shared<_>> = requests.iter().map(|request| reply(request).unwrap()).collect();
        let first = replies[0].text().unwrap();
        assert!(Arc::ptr_eq(&first, &replies[0].text().unwrap()), "a second request builds no new text");
        assert!(Arc::ptr_eq(&first, &replies[1].text().unwrap()), "the members share one text");
        assert_eq!(&*first, serde_json::to_value(value()).unwrap().to_string());
        assert_eq!(&*first, serde_json::to_string(&replies[1]).unwrap());
        // A new reply has a text of its own.
        let other = Shared::new(value());
        assert!(!Arc::ptr_eq(&first, &other.text().unwrap()));
        assert_eq!(*first, *other.text().unwrap());
    }

    #[test]
    fn the_reply_leaves_the_memory_with_the_last_member() {
        static READS: Reads<usize> = Reads::new();
        let gate = Arc::new(Mutex::new(()));
        let count = Arc::new(AtomicUsize::new(0));
        let running = gate.lock().unwrap();
        let requests: Vec<_> = (0..3).map(|_| request(&READS, "p", &gate, counted(&count))).collect();
        until("three requests wait", || READS.waiting(Path::new("p")) == 3);
        drop(running);
        let replies: Vec<Shared<usize>> = requests.iter().map(|request| reply(request).unwrap()).collect();
        let weak = Arc::downgrade(&replies[0].0);
        assert!(lock(&READS.waiting).is_empty(), "the map holds no group after its read began");
        assert!(weak.upgrade().is_some());
        drop(replies);
        assert!(weak.upgrade().is_none(), "the reply left the memory with the last member");
    }

    #[test]
    fn a_leader_that_fails_leaves_no_member_waiting() {
        static READS: Reads<usize> = Reads::new();
        let gate = Arc::new(Mutex::new(()));
        let count = Arc::new(AtomicUsize::new(0));
        let first_fails = || {
            let count = count.clone();
            move || {
                let number = count.fetch_add(1, SeqCst) + 1;
                if number == 1 {
                    panic!("the first read fails (a panic that this test expects)");
                }
                Ok(number)
            }
        };
        let running = gate.lock().unwrap();
        let requests: Vec<_> = (0..3).map(|_| request(&READS, "p", &gate, first_fails())).collect();
        until("three requests wait", || READS.waiting(Path::new("p")) == 3);
        drop(running);
        let (mut replied, mut failed) = (0, 0);
        for request in &requests {
            match request.recv_timeout(LIMIT) {
                Ok(Ok(number)) => {
                    assert!(*number > 1);
                    replied += 1;
                }
                Ok(Err(error)) => panic!("a member got an error: {error}"),
                Err(RecvTimeoutError::Disconnected) => failed += 1,
                Err(RecvTimeoutError::Timeout) => panic!("a member still waits 10 s after its leader failed"),
            }
        }
        assert_eq!((replied, failed), (2, 1), "the two members got a reply of a later read");
        assert!(count.load(SeqCst) >= 2);
        assert_eq!(READS.waiting(Path::new("p")), 0);
    }
}
