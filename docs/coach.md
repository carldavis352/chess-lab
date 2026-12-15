# The coach

Small AI models write well and play chess badly. So Chess Lab doesn't ask them to work anything out: Stockfish does the chess, and the model puts it into words.

## Choosing a model

Chess Lab offers every coach it finds. Choose between them above the question box.

### On your own computer

Free and private, and it works offline. Install [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai) and get a model:

- **Ollama:** `ollama pull llama3.2:3b` (any chat model will do)
- **LM Studio:** download a model, then start its server on the **Developer** page, or with `lms server start`

Chess Lab finds it the next time you open a page with the coach. If you have several, it starts with the smallest general one.

Bigger models explain better. In a try-out of three questions, two 14B models gave usable answers to all of them. Smaller ones are quicker and fit more computers, but expect Stockfish's own explanation to step in more often. A first answer can take a minute while the model loads.

### An online service

Any service with an OpenAI-style chat API works. On the **Settings** page, enter:

1. its address, up to and including the version, such as `https://api.example.com/v1`;
2. a small model's name;
3. the name of an environment variable that holds your API key.

Set that variable, then restart Chess Lab. On Windows, run `setx COACH_API_KEY "your key"`, quit Chess Lab from its icon, sign out of Windows and in again, then start it. You can instead put `"apiKey"` in the [settings file](settings.md). The key is never shown in the app or sent to the browser.

### An AI tool you're signed in to

If Claude Code (`claude`), Codex (`codex`), Grok (`grok`) or Antigravity (`agy`) is installed and signed in, it appears in the list and uses your own account. Chess Lab starts with the tool's small model where it has one, such as Haiku. Claude and Codex may also ask Stockfish about further lines while they answer.

### No AI

**Stockfish only** answers straight from the engine's findings, in plain sentences.

### Changing the model

Chess Lab picks a small model by itself. To use another one, open **Settings** and choose it, and its effort where there is one, under the coach's name. That is saved in the settings file and used for every game.

You can also pick a model above a question on the **Ask** tab. Only that browser remembers it, and it wins over the saved one until you change the model on the Settings page again.

## How an answer is made

1. **Stockfish looks first.** It finds the best lines in the position, checks any move you named, and works out what the last move cost and why: a piece left where it can be taken, a defender that moved away, a fork, a mate.
2. **The model gets those facts** and your question, with instructions to add nothing. Local models and online services get a shorter prompt, with the pieces listed in words instead of drawn as a board.
3. **The answer is checked** against the position and Stockfish's lines:
   - every move named must be legal in the position, just before it, or along one of the lines;
   - every evaluation, percentage and "mate in N" must be one Stockfish gave;
   - statements such as "the knight on c6 attacks the bishop on b5" must be true on the board.
4. **If something is wrong**, the model is told what and asked once more. If the second answer is wrong too, you get Stockfish's own explanation, and the line underneath says so.

### What the check can't catch

A true statement can still be the wrong reason. If a model calls a legal move "good for controlling the centre", nothing proves that false. When an explanation sounds odd, trust Stockfish's lines.

## What is sent

With an online service or a signed-in AI tool, each question sends your question, the game's moves, the position, Stockfish's findings and the earlier questions in that conversation. Player names are not included. Nothing is sent until you ask. See [Privacy](privacy.md).
