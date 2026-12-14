"""Cross-process, reentrant short commit lock for one library's durable mutations."""
from contextlib import contextmanager
import errno
from functools import wraps
from pathlib import Path
import os
import threading

_local = threading.local()
_mutex = threading.RLock()


class CommitLockBusy(BlockingIOError):
    """Raised when non-blocking commit lock acquisition finds another holder."""


@contextmanager
def commit_lock(vault: Path, *, blocking: bool = True):
    """Serialize admission, cancellation, startup fencing and wiki publication."""
    vault_path = Path(vault)
    if vault_path.is_symlink():
        raise ValueError(f'Linked library vault refused: {vault_path}')
    meta_dir = vault_path / '.octopus-kb'
    if meta_dir.is_symlink():
        raise ValueError(f'Linked library metadata directory refused: {meta_dir}')
    raw_lock = meta_dir / 'document-commit.lock'
    if raw_lock.is_symlink():
        raise ValueError(f'Linked commit lock refused: {raw_lock}')
    path = vault_path.resolve() / '.octopus-kb' / 'document-commit.lock'
    if not _mutex.acquire(blocking=blocking):
        raise CommitLockBusy(f'Commit lock busy: {path}')
    try:
        held = getattr(_local, 'held', {})
        key = str(path)
        if key in held:
            yield
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.parent.is_symlink() or path.is_symlink():
            raise ValueError(f'Linked commit lock refused: {path}')
        open_flags = os.O_CREAT | os.O_RDWR | (getattr(os, 'O_NOFOLLOW', 0) if os.name != 'nt' else 0)
        try:
            fd = os.open(path, open_flags, 0o600)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(f'Linked commit lock refused: {path}') from exc
            raise
        locked = False
        try:
            if os.name == 'nt':
                import msvcrt
                if os.fstat(fd).st_size == 0:
                    os.write(fd, b'0')
                os.lseek(fd, 0, os.SEEK_SET)
                try:
                    msvcrt.locking(fd, msvcrt.LK_LOCK if blocking else msvcrt.LK_NBLCK, 1)
                except OSError as exc:
                    if not blocking:
                        raise CommitLockBusy(f'Commit lock busy: {path}') from exc
                    raise
            else:
                import fcntl
                flags = fcntl.LOCK_EX if blocking else (fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    fcntl.flock(fd, flags)
                except OSError as exc:
                    if not blocking and (
                        isinstance(exc, BlockingIOError)
                        or exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK)
                    ):
                        raise CommitLockBusy(f'Commit lock busy: {path}') from exc
                    raise
            locked = True
            held[key] = True
            _local.held = held
            try:
                yield
            finally:
                del held[key]
        finally:
            if locked:
                if os.name == 'nt':
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
    finally:
        _mutex.release()


def serialized_job_mutation(fn):
    """Lock job operations whose first argument is documents.sqlite."""
    @wraps(fn)
    def wrapped(db_path, *args, **kwargs):
        with commit_lock(Path(db_path).parent.parent):
            return fn(db_path, *args, **kwargs)
    return wrapped
