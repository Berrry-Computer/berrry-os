# Security

## Reporting a vulnerability

Please report security problems privately through GitHub: on this repo's
**Security** tab, choose **Report a vulnerability**. Don't open a public issue
for anything that could be used against someone's phone.

Include what you found, how to reproduce it, and which host it affects
(Android / Minimal Phone, iOS, Kindle, bare metal). You'll get an answer in the
advisory thread.

## What to expect from Berrry OS

Berrry OS is a launcher and phone app that runs widget JavaScript and coding
agents with the app's full permissions. The README's
["Security, honestly"](README.md#security-honestly) section says what is and
isn't protected. The design docs:

- [docs/security-modes.md](docs/security-modes.md): Normal and Dev modes, the boot guard, and Rescue
- [docs/control-protocol.md](docs/control-protocol.md): the local control socket and who may connect
- [docs/berrry-wine.md](docs/berrry-wine.md), "Windows content: what Berrry OS ships"

These are not vulnerabilities by themselves, because they are documented design:
- widget or agent code doing what the app can do
- Dev mode trusting `/sdcard`
- a LAN bridge you turned on yourself
