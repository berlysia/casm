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
if status != 0 or output.split() != [b"PTY_OK"] + ([b"TTY_OK"] if sys.argv[1:] else []):
    sys.exit("unexpected shell status or PTY output")
print("PTY_OK")
`;
