"""Only called by probe, against its freshly created dummy token."""
import errno
import os
import stat
import sys

root, operation = sys.argv[1:]
name = "antigravity-oauth-token-unified"
source = os.path.join(root, "home", ".gemini", "antigravity-cli", name)
link = os.path.join(os.environ["HOME"], ".gemini", "antigravity-cli", name)
if os.readlink(link) != source or not stat.S_ISREG(os.lstat(source).st_mode):
    sys.exit("UNEXPECTED_TARGET")

fd = os.open(link, os.O_RDONLY)
try:
    before = os.fstat(fd)
    if not os.path.samestat(before, os.stat(source)):
        sys.exit("UNEXPECTED_TARGET")
    path = "/dev/fd/" + str(fd)
    try:
        if operation == "truncate":
            os.truncate(path, 0)
        elif operation == "chmod":
            os.chmod(path, stat.S_IMODE(before.st_mode) ^ stat.S_IWUSR)
        elif operation == "utimes":
            os.utime(path, (1000000000, 1000000000))
        else:
            sys.exit("UNKNOWN_OPERATION")
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EPERM, errno.EBADF, errno.EINVAL):
            raise

    after = os.stat(source)
    fields = ("st_dev", "st_ino", "st_size", "st_mode", "st_atime_ns", "st_mtime_ns", "st_ctime_ns")
    if any(getattr(before, key) != getattr(after, key) for key in fields):
        sys.exit("SOURCE_CHANGED")
    if os.pread(fd, 5, 0) != b"fake":
        sys.exit("CONTENT_CHANGED")
    print("UNCHANGED")
finally:
    os.close(fd)
