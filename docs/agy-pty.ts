// tee can still print to stdout when opening the substituted descriptor fails.
// Return the second copy via stderr so the caller can check both independently.
export const processSubstitution = "printf FD_OK | /usr/bin/tee >(/bin/cat >&2)";

// Passed inline to Python because the worker cannot read the host checkout.
export const ptyProbe = String.raw`
import errno, os, pty, sys

shell = """
test -t 0 && test -t 1 && test -t 2 || exit 1
printf PTY_
/bin/cat <<EOF
OK
EOF
if [[ $1 == tty ]]; then
    printf TTY_OK > /dev/tty || exit 2
elif [[ $1 == stdio ]]; then
    printf 'OUT_OK ' > /dev/stdout || exit 3
    printf ERR_OK > /dev/stderr || exit 4
fi
"""
pid, master = pty.fork()
if pid == 0:
    os.execv("/bin/zsh", ["zsh", "-fc", shell, "probe"] + sys.argv[1:])
output = bytearray()
try:
    while True:
        try:
            data = os.read(master, 1024)
        except OSError as error:
            if error.errno == errno.EIO:
                break
            raise
        if not data:
            break
        output.extend(data)
finally:
    os.close(master)
    _, status = os.waitpid(pid, 0)
extra = {"tty": [b"TTY_OK"], "stdio": [b"OUT_OK", b"ERR_OK"]}.get(sys.argv[-1], [])
if status != 0 or output.split() != [b"PTY_OK"] + extra:
    sys.exit("unexpected shell status or PTY output")
print("PTY_OK")
`;

// Keep a disposable PTY open outside Seatbelt. Only its pathname reaches the
// sandbox, never its descriptors or the name of an actual user's terminal.
export const withPeerPty = String.raw`
import os, subprocess, sys
master, slave = os.openpty()
try:
    path = os.ttyname(slave)
    for flags in (os.O_RDONLY, os.O_WRONLY):
        os.close(os.open(path, flags | os.O_NOCTTY | os.O_NONBLOCK))
    sys.exit(subprocess.call([*sys.argv[1:], path], close_fds=True, timeout=120))
finally:
    os.close(slave)
    os.close(master)
`;
