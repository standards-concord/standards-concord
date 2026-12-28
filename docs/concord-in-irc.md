# Concord in your IRC channel

If you see `concord` in a W3C IRC channel, a working group has asked it to help keep the minutes of a call. Concord is an open-source tool for developing standards together ([standards-concord](https://github.com/standards-concord/standards-concord)).

## What it does

- **Listening.** It reads what is typed in the channel during the call, so the group's minutes in Concord hold what was typed as well as what was said. It says once who it is, and writes nothing else.
- **Taking notes,** only when someone who runs the call switches it on for that call. It then writes a short summary of what each person says in the call, as a scribe would: `AnaRuiz: suggests treating a berth as a kind of place`. The summaries are written by AI, from the call's transcript. They are summaries, not people's words, and they can be wrong. Decisions (`RESOLVED:`) and actions (`ACTION:`) are written only when a person in the call puts them in.

It reads only the channel it was asked to join, never private messages, and never anything typed before it joined.

## How to stop it

Anyone can, in the channel:

- `concord, stop` stops the notes. It stays to listen.
- `concord, bye` makes it leave.

In the call, saying "off the record" pauses the notes at once; nothing said until the people running the call resume them is written. If someone starts scribing (`scribe+`, `scribe: name`), Concord stops writing and only listens.

What it already wrote can't be taken back from the channel's log, as with any scribe. You can correct a line the usual way, with `s/old/new/`.

## More

How it works, and every setting: [w3c-minutes.md](w3c-minutes.md).
