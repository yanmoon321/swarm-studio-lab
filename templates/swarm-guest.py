"""Run inside bwrap. Only the separate interpreter imports project code.

The supervisor keeps the frame id and the selected fields private. Neither
interpreter is sent any expected result or allowed to decide the verdict.
"""
import ctypes
import json
import os
import subprocess
import sys

worker = r"""
import copy
import importlib
import json
import os
import resource
import sys

resource.setrlimit(resource.RLIMIT_AS, (536870912, 536870912))
sys.path.insert(0, '/work')
write = os.write
loads, dumps = json.loads, json.dumps
clone = copy.deepcopy

def encode(obj):
    # Reject lossy conversions such as integer dict keys, tuples or NaN.
    stack = [obj]
    steps = 0
    while stack:
        steps += 1
        if steps > 200000:
            raise ValueError('too many values')
        value = stack.pop()
        if type(value) is list:
            stack.extend(value)
        elif type(value) is dict and all(type(k) is str for k in value):
            stack.extend(value.values())
        elif type(value) not in (str, int, float, bool, type(None)):
            raise ValueError('not JSON')
    return dumps(obj, allow_nan=False, separators=(',', ':'), sort_keys=True)


def run(command):
    name, member, args, pure, as_tuple = command
    filename = '/work/' + name
    if os.path.realpath(filename) != filename or not os.path.isfile(filename):
        raise ValueError('path')
    module = importlib.import_module(name[:-3].replace('/', '.'))
    if vars(module).get('__file__') != filename:
        raise ValueError('wrong module')
    target = vars(module)[member]
    if not callable(target):
        raise TypeError('entry')
    def invoke(values):
        try:
            result = target(*values)
        except Exception as e:
            if type(e).__module__ != 'builtins':
                raise
            return {'exception': type(e).__name__}
        if as_tuple:
            if type(result) is not tuple:
                raise TypeError('expected a top-level tuple')
            result = list(result)
        return {'value': result}
    copy = clone(args) if pure else None
    first = invoke(args)
    encoded = encode(first)
    if pure:
        original = encode(copy)
        if encode(args) != original or encode(invoke(copy)) != encoded:
            return {'mutation': True}
        if encode(first) != encoded or encode(copy) != original or encode(args) != original:
            return {'mutation': True}
    return first


for line in sys.stdin.buffer:
    try:
        result = encode(run(loads(line)))
    except BaseException:
        result = '{"runtime":true}'
    write(1, result.encode('ascii') + b'\n')
"""

# Deny inspection through /proc and send only one input at a time, after exec.
if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE
    raise RuntimeError("process isolation")
packet = json.load(sys.stdin.buffer)
rows = []
kind = "receipt"


def leaf(value, key):
    for part in key.split(".") if key else ():
        if isinstance(value, list):
            if part == "length":
                value = len(value)
                continue
            if not part.isascii() or not part.isdigit() or str(int(part)) != part:
                raise KeyError()
            value = value[int(part)]
        elif isinstance(value, dict):
            value = value[part]
        else:
            raise KeyError()
    if type(value) is int and abs(value) > 9007199254740991:
        return ["integer", str(value)]
    return ["python", json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))]


with subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c", worker], stdin=subprocess.PIPE,
                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={}) as child:
    try:
        for spec in packet["calls"]:
            kind = "receipt"
            command = [spec["name"], spec["member"], spec["args"], spec.get("pure", False), spec.get("tuple", False)]
            child.stdin.write(json.dumps(command).encode("ascii") + b"\n")
            child.stdin.flush()
            line = child.stdout.readline(524289)
            if not line.endswith(b"\n") or len(line) > 524288:
                break
            observed = json.loads(line)
            if type(observed) is not dict or len(observed) != 1:
                break
            if "runtime" in observed or ("exception" in observed and not spec.get("raises")):
                kind = "runtime"
                break
            if "mutation" in observed or (spec.get("raises") and "value" in observed):
                kind = "mismatch"
                break
            wanted = "exception" if spec.get("raises") else "value"
            if wanted not in observed:
                break
            value = observed[wanted]
            if wanted == "exception" and type(value) is not str:
                break
            keys = sorted(value) if type(value) is dict and spec.get("shape") else None
            kind = "missing"
            fields = [leaf(value, key) for key in spec["fields"]]
            rows.append({"keys": keys, "result": fields})
        else:
            child.stdin.close()
            if not child.stdout.read(1) and child.wait() == 0:
                kind = "complete"
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, RecursionError):
        pass
    finally:
        if child.poll() is None:
            child.kill()

print(json.dumps({"id": packet["id"], "rows": rows, "kind": kind}, allow_nan=False))
