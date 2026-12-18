# Actor-Owned Local Persistence

## Decide these before you write code

- **Identity:** every record has a stable ID that never changes between saves.
- **Missing file:** pick one meaning and write it down, for example "first launch, empty store".
- **Read failure:** accept an empty store only for a confirmed no-such-file error. A false [`fileExists(atPath:)`](https://developer.apple.com/documentation/foundation/filemanager/fileexists(atpath:)) result can also mean inaccessible or undetermined existence; propagate other read failures without publishing an empty cache.
- **Corrupt file:** surface an error. Never decode-fail into an empty cache and then overwrite the bad file on the next save, because that silently destroys user data.
- **Duplicate IDs:** reject them, both on load and on insert, with a defined error. `Dictionary(uniqueKeysWithValues:)` traps on duplicates, so do not feed it unvalidated input.
- **Recovery and staging** (backups, quarantine of bad files, migrations): these are project-owned policies. Document them in the consuming project.
- **Availability:** use the project's real deployment target. Do not assume a global OS floor.

## What the actor does and does not protect

An actor serializes access to its own state ([Swift book: Concurrency](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/concurrency/); [SE-0306](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0306-actors.md)). It does not coordinate other actors, other processes, extensions, or anything else writing the same file. Actor methods are reentrant: at every `await`, other calls can run and change state. So a read-modify-write split across an `await` can lose updates. Two ways to keep it correct:

- Keep the stage-serialize-write-publish span synchronous, with no `await` inside it, or
- Use an owned serialized transaction or generation counter, and re-validate after resuming.

Never hold a synchronous lock across an `await`.

## Atomic writes

`.atomic` writes to an auxiliary file and then replaces the original with it ([Apple: NSData.WritingOptions.atomic](https://developer.apple.com/documentation/foundation/nsdata/writingoptions/atomic)). That protects readers from seeing a half-written file. It is not proof of crash durability, it is not a transaction across several files, and it does not coordinate between processes.

## Secrets

Tokens, passwords, and keys belong in the platform's secure storage under its access contract ([Apple: Keychain Services](https://developer.apple.com/documentation/security/keychain-services)). Never put them in this JSON file or in logs.

## Example

Check the consumer's Swift language mode, default isolation, and Foundation availability before compiling this example.

```swift
// Synchronous on purpose: no await between staging, writing, and publishing.
private func commit(_ candidate: [NoteID: Note]) throws {
    do {
        let ordered = candidate.values.sorted { $0.id.raw.uuidString < $1.id.raw.uuidString }
        let data = try JSONEncoder().encode(ordered)
        try data.write(to: fileURL, options: .atomic)
    } catch {
        throw NoteStoreError.writeFailed(error) // cache keeps last good state
    }
    cache = candidate
}
```

Notes:

- The UI model is a separate `@MainActor` type. It reaches the store only through `await`, so the store never touches UI state.
- The file I/O here is synchronous, so it occupies the store's executor while it runs. For large files, measure first, and then move encoding off the actor only if you keep the staged-commit guarantees.
- Payload types are `Codable` and `Sendable` so they can cross the actor boundary. Confirm that against the consumer's toolchain and language mode.
