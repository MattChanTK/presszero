# Security

## Reporting a vulnerability

Please report security issues privately with GitHub's **Report a vulnerability** button on this repo's Security tab. Don't open a public issue for them. Include steps to reproduce and what an attacker could do.

## Scope

In scope: anything in `src/` that could leak API keys or call transcripts, let someone other than the operator place calls or inject audio or tool calls, or bypass the field blocks in `src/gemini_bridge.js`.

Out of scope: costs from calls you place yourself, Twilio, Gemini or Cloudflare service issues, and `kit/` (report those at [MattChanTK/dev-kit](https://github.com/MattChanTK/dev-kit)).

## Running it safely

- Keys live in `.env` (git-ignored). Never commit them or paste them into an issue.
- `src/server.js` listens on localhost and is reached through a Cloudflare tunnel only during a call. Don't expose port 8787 any other way.
- Transcripts in `logs/` hold whatever was said on the call. Treat them as personal data.
