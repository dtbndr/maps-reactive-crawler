import os, pty, select, subprocess, sys, time

mode = sys.argv[1]
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = bytearray()
sent_choice = False
sent_loc_confirm = False
sent_preview_confirm = False
deadline = time.monotonic() + 12
while time.monotonic() < deadline:
    readable, _, _ = select.select([master], [], [], 0.1)
    if readable:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        out.extend(data)
        if not sent_choice and b'Select candidate number, or cancel: ' in out:
            os.write(master, b'cancel\n' if mode == 'cancel-select' else b'2\n')
            sent_choice = True
        if not sent_loc_confirm and b'Only yes confirms: ' in out:
            os.write(master, b'no\n' if mode == 'decline-select' else b'yes\n')
            sent_loc_confirm = True
        if not sent_preview_confirm and b'READY: Type yes and press Enter: ' in out:
            os.write(master, b'no\n' if mode == 'decline-preview' else b'yes\n')
            sent_preview_confirm = True
    if child.poll() is not None and not readable:
        break
if child.poll() is None:
    child.kill()
child.wait()
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(child.returncode if child.returncode >= 0 else 1)
