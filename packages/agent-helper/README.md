# chrome-llm-agent-helper

Native messaging helper for the [Chrome LLM platform](https://github.com/gosienna/Project14_ChromeLLMBackend) Chrome extension.

Lets the extension talk to local agent CLIs (**Grok CLI**, **Codex**, **Claude Code**, and **Antigravity**) with each agent's own file, shell, and web tools disabled.

## Requirements

- Node.js >= 22
- macOS or Linux (Windows is not supported yet)
- Google Chrome with the Chrome LLM platform extension installed

## Usage

Install the native messaging host for Chrome:

```bash
npx chrome-llm-agent-helper install
```

If you loaded an unpacked/dev build of the extension, pass its 32-letter extension ID from `chrome://extensions`:

```bash
npx chrome-llm-agent-helper install --extension-id <your-extension-id>
```

### Other commands

```bash
# Sign in to an agent (grok-cli, codex-cli, claude-code, antigravity)
npx chrome-llm-agent-helper login <agent>

# Or store an API key instead of signing in
npx chrome-llm-agent-helper key <agent>

# Check installation and detected agent CLIs
npx chrome-llm-agent-helper doctor

# Remove the helper, Chrome manifest entry, saved keys, and sign-ins
npx chrome-llm-agent-helper uninstall
```

## License

MIT
