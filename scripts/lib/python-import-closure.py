#!/usr/bin/env python3
"""Print a deterministic closure of local Python imports for entrypoint files."""

import ast
import importlib.util
import json
from pathlib import Path
import sys
import sysconfig


class ClosureError(Exception):
    pass


def is_within(path, root):
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def is_standard_library_module(name):
    top_level = name.split('.', 1)[0]
    standard_names = getattr(sys, 'stdlib_module_names', ())
    if top_level in standard_names:
        return True
    try:
        spec = importlib.util.find_spec(top_level)
    except (ImportError, ModuleNotFoundError, ValueError):
        return False
    if spec is None:
        return False
    if spec.origin in ('built-in', 'frozen'):
        return True
    paths = sysconfig.get_paths()
    roots = {
        Path(paths['stdlib']).resolve(),
        Path(paths.get('platstdlib', paths['stdlib'])).resolve(),
    }
    if spec.origin and any(is_within(Path(spec.origin).resolve(), root) for root in roots):
        return True
    locations = spec.submodule_search_locations or ()
    return any(
        any(is_within(Path(location).resolve(), root) for root in roots)
        for location in locations
    )


def import_target(library_root, module_name):
    if not module_name:
        return None
    parts = module_name.split('.')
    if any(not part.isidentifier() for part in parts):
        return None
    base = library_root.joinpath(*parts)
    module_file = base.with_suffix('.py')
    if module_file.is_file():
        return module_file
    package_init = base / '__init__.py'
    if package_init.is_file():
        return package_init
    if base.is_dir():
        return base
    return None


def module_package_parts(library_root, source):
    relative = source.relative_to(library_root)
    parts = list(relative.with_suffix('').parts)
    if parts[-1] == '__init__':
        return parts[:-1]
    return parts[:-1]


def closure_for(library_root, entrypoint_names):
    entrypoints = {}
    for name in entrypoint_names:
        source = (library_root / name).resolve(strict=True)
        if not is_within(source, library_root) or not source.is_file() or source.suffix != '.py':
            raise ClosureError(f'Python entrypoint is not a file inside the hook library: {name}')
        entrypoints[source] = name

    visited = set()
    closure = set()

    def visit_local(module_name, source_name):
        parts = module_name.split('.')
        for index in range(1, len(parts) + 1):
            partial_name = '.'.join(parts[:index])
            target = import_target(library_root, partial_name)
            if target is None:
                return False
            if not is_within(target.resolve(strict=True), library_root):
                raise ClosureError(
                    f"local Python import '{module_name}' in {source_name} "
                    'resolves outside the hook-library root'
                )
            if target.is_dir():
                continue
            if index < len(parts) and target.name != '__init__.py':
                raise ClosureError(
                    f"local Python import '{module_name}' in {source_name} "
                    f"crosses non-package module '{partial_name}'"
                )
            visit(target, partial_name)
        return True

    def imported_module(module_name, source_name, *, relative=False):
        if visit_local(module_name, source_name):
            return True
        if not relative and is_standard_library_module(module_name):
            return False
        qualifier = 'relative local Python import' if relative else 'local Python import'
        raise ClosureError(f"{qualifier} '{module_name}' referenced by {source_name} does not exist")

    def visit(source, module_name):
        source = Path(source)
        if source in visited:
            return
        visited.add(source)
        try:
            tree = ast.parse(source.read_text(encoding='utf-8'), filename=str(source))
        except (OSError, SyntaxError, UnicodeError) as error:
            relative = source.relative_to(library_root).as_posix()
            raise ClosureError(f'cannot parse Python hook module {relative}: {error}') from error
        relative = source.relative_to(library_root).as_posix()
        if source not in entrypoints:
            closure.add(relative)

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported_module(alias.name, relative)
            elif isinstance(node, ast.ImportFrom):
                if node.level:
                    package_parts = module_package_parts(library_root, source)
                    if node.level > len(package_parts):
                        raise ClosureError(
                            f'relative local Python import in {relative} goes beyond the hook-library root'
                        )
                    base_parts = package_parts[:len(package_parts) - node.level + 1]
                    if node.module:
                        base_parts.extend(node.module.split('.'))
                    imported_name = '.'.join(base_parts)
                    local = imported_module(imported_name, relative, relative=True)
                elif node.module:
                    imported_name = node.module
                    local = imported_module(imported_name, relative)
                else:
                    imported_name = ''
                    local = False

                # ``from package import child`` also loads a sibling module when
                # child resolves to a local file; attributes in ordinary files
                # remain attributes because there is no matching local path.
                if node.module and local:
                    for alias in node.names:
                        if alias.name == '*':
                            raise ClosureError(
                                f"wildcard local Python import from '{imported_name}' in {relative} cannot be resolved"
                            )
                        child_name = f'{imported_name}.{alias.name}'
                        if import_target(library_root, child_name) is not None:
                            imported_module(child_name, relative, relative=True)
                elif node.level and not node.module:
                    for alias in node.names:
                        if alias.name == '*':
                            raise ClosureError(
                                f'wildcard relative Python import in {relative} cannot be resolved'
                            )
                        child_name = '.'.join(base_parts + [alias.name])
                        imported_module(child_name, relative, relative=True)

    for source, name in entrypoints.items():
        module_name = Path(name).with_suffix('').as_posix().replace('/', '.')
        visit(source, module_name)

    return sorted(closure)


def main(argv):
    if len(argv) < 3:
        raise ClosureError('usage: python-import-closure.py <library-root> <entrypoint> [<entrypoint> ...]')
    library_root = Path(argv[1]).resolve(strict=True)
    if not library_root.is_dir():
        raise ClosureError(f'hook library is not a directory: {library_root}')
    print(json.dumps(closure_for(library_root, argv[2:]), separators=(',', ':')))


if __name__ == '__main__':
    try:
        main(sys.argv)
    except (ClosureError, OSError) as error:
        print(f'python import closure: {error}', file=sys.stderr)
        sys.exit(2)
