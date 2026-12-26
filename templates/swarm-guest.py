"""Isolated worker. Only the host supervisor selects fields and evaluates assertions."""
import copy
import importlib
import json
import os
import sys

if sys.platform == 'linux':
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (536870912, 536870912))
root = os.getcwd()
sys.path.insert(0, root)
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
            for key in value:
                key.encode('utf-8')
            stack.extend(value.values())
        elif type(value) is str:
            # ASCII JSON would silently merge two Python surrogate code
            # points into a single scalar on the receiving side.
            value.encode('utf-8')
        elif type(value) not in (int, float, bool, type(None)):
            raise ValueError('not JSON')
    return dumps(obj, allow_nan=False, separators=(',', ':'), sort_keys=True)


def run(command):
    name, member, args, pure, as_tuple, tuple_args = command
    filename = os.path.join(root, *name.split('/'))
    if os.path.realpath(filename) != filename or not os.path.isfile(filename):
        raise ValueError('path')
    module = importlib.import_module(name[:-3].replace('/', '.'))
    if vars(module).get('__file__') != filename:
        raise ValueError('wrong module')
    target = vars(module)[member]
    if not callable(target):
        raise TypeError('entry')
    def invoke(values):
        # Do not mutate the JSON snapshot used for the purity check. Nested
        # mutable values remain shared with that snapshot during each call.
        positional = values.copy()
        for index in tuple_args:
            positional[index] = tuple(values[index])
        try:
            result = target(*positional)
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
    data = memoryview(result.encode('ascii') + b'\n')
    while data:
        sent = write(1, data)
        if not sent:
            raise IOError('pipe')
        data = data[sent:]
