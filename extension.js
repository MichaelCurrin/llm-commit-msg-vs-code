const vscode = require("vscode");
const { exec } = require("node:child_process");
const { promisify } = require("node:util");
const asyncExec = promisify(exec);

const SYSTEM_PROMPT = `\
You are a helpful assistant that generates concise and informative Git commit messages based on the
provided diff, describing changes to all the files in the diff and summarising the changes at a high-level if necessary.

Provide a SINGLE commit message of ONE LINE, of length 50 to 72 characters. Only if more details need to be covered, then below that add an empty line and a DESCRIPTION below it of one or two lines.

<START OF COMMIT MESSAGE FORMAT>
<type>(<scope>): <subject>
<blank line>
<body>
<END OF COMMIT MESSAGE FORMAT>

Do not return anything else. No preamble or intro.  No conclusion.

Here is the conventional commit specification:

<START OF CONVENTIONAL COMMIT SPECIFICATION>
- \`feat\` - feature
- \`fix\`
- \`style\`
- \`refactor\`
- \`build\` - a change in the build system.
- \`perf\` - performance
- \`ci\` - changes to the CI.
- \`docs\` - changes to documentation files or docs in code.
- \`test\` - relating to running tests.
- \`chore\` - changes to configs, file renames or moves, changes to dependencies.
- \`revert\`
<END OF CONVENTIONAL COMMIT SPECIFICATION>

Create commits based on that. Pick one of those that is most suitable.

e.g. <START OF EXAMPLE>feat: Add foo to bar.<END OF EXAMPLE>

If a file is created or deleted, pay special attention to mentioning this.
`;

const USER_PROMPT_TEMPLATE = `\
Generate a single one-line conventional commit message and nothing else, using the following Git diff:

<START OF DIFF>
{GIT_DIFF}
<END OF DIFF>
`;

/**
 * Return VS Code Git API v1 if available.
 *
 * @returns {import('vscode').Extension<any>["exports"] | undefined} Git API exports or undefined.
 */
function getGitApi() {
  const gitExtension = vscode.extensions.getExtension("vscode.git");
  if (!gitExtension) {
    return undefined;
  }
  const exports = gitExtension.exports;
  if (!exports || typeof exports.getAPI !== "function") {
    return undefined;
  }
  return exports.getAPI(1);
}

/**
 * Execute a git diff command in the given working directory.
 *
 * @param {string} cwd Working directory path.
 * @param {boolean} staged Whether to diff staged changes only.
 *
 * @returns {Promise<string>} Diff output text.
 */
async function gitDiffFallback(cwd, staged) {
  const args = staged ? "diff --staged" : "diff";
  const { stdout } = await asyncExec(`git ${args}`, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Get a unified diff string from the first available repository using the Git extension API.
 * Falls back to invoking the git binary if necessary.
 *
 * @param {any} api VS Code Git API v1.
 *
 * @returns {Promise<{ repo: any, diff: string }>} Repository and its diff string.
 */
async function getRepositoryDiff(api) {
  if (
    !api ||
    !Array.isArray(api.repositories) ||
    api.repositories.length === 0
  ) {
    throw new Error("No Git repository found.");
  }
  const repo = api.repositories[0];

  if (typeof repo.diffWithHEAD === "function") {
    const diff = await repo.diffWithHEAD();
    if (typeof diff === "string") {
      return { repo, diff };
    }
  }
  if (typeof repo.diffIndexWithHEAD === "function") {
    const diff = await repo.diffIndexWithHEAD();
    if (typeof diff === "string") {
      return { repo, diff };
    }
  }

  const cwd = repo.rootUri?.fsPath;
  const diff = await gitDiffFallback(cwd || process.cwd(), true);
  return { repo, diff };
}

/**
 * Call an OpenAI-compatible chat completions endpoint (Ollama) to generate a commit message.
 *
 * @param {string} endpoint Base URL to the API, e.g. http://localhost:11434/v1.
 * @param {string} model Model name.
 * @param {string} git_diff Unified diff text.
 *
 * @returns {Promise<string>} Generated commit message.
 */
async function generateCommitMessageWithLLM(endpoint, model, git_diff) {
  const userPrompt = USER_PROMPT_TEMPLATE.replace(
    "{GIT_DIFF}",
    git_diff.trim(),
  );

  const res = await fetch(`${endpoint}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      stream: false,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => String(res.status));
    throw new Error(`LLM request failed: ${res.status} ${text}`);
  }
  const data = await res.json();
  const hasChoices = data && typeof data === "object" && "choices" in data;
  const choices = hasChoices ? /** @type {any} */ (data).choices : undefined;
  const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
  const content =
    firstChoice &&
      firstChoice.message &&
      typeof firstChoice.message.content === "string"
      ? firstChoice.message.content
      : undefined;
  if (!content) {
    throw new Error("LLM returned no content.");
  }
  return stripOuterCodeFence(content.trim());
}

/**
 * Strip a surrounding triple backtick code fence (optionally with language) from text.
 *
 * FIXME: Why '\``', can it just be '`'. And fix test.
 *
 * @param {string} text Raw text possibly wrapped in backtick fences.
 * @returns {string} Unfenced text.
 */
function stripOuterCodeFence(text) {
  let result = text.trim();
  if (!result.startsWith("\``") && !result.endsWith("\``")) {
    return result;
  }

  // Remove leading fence line: \`` or \``lang
  if (result.startsWith("\``")) {
    const firstNewlineIdx = result.indexOf("\n");
    if (firstNewlineIdx !== -1) {
      result = result.slice(firstNewlineIdx + 1);
    } else {
      result = result.replace(/^\``+/, "");
    }
  }

  // Remove trailing fence: on its own line or at end
  if (result.endsWith("\``")) {
    // If there's a trailing newline then the last three backticks should be on the final line
    const lastFenceIdx = result.lastIndexOf("\``");
    if (lastFenceIdx !== -1) {
      result = result.slice(0, lastFenceIdx);
    }
  }
  return result.trim();
}

/**
 * Generate and set the commit message for the active repository.
 * Logs progress using console debug/info/error messages.
 *
 * @returns {Promise<void>} Nothing.
 */
async function generateAndApplyCommitMessage() {
  const api = getGitApi();
  if (!api) {
    throw new Error("VS Code Git extension not available.");
  }
  console.debug("[llm-commit-msg] Preparing diff");
  let { repo, diff } = await getRepositoryDiff(api);
  if (typeof diff !== "string") {
    // Ensure a string diff by falling back to shell git.
    const cwd = repo?.rootUri?.fsPath || process.cwd();
    diff = await gitDiffFallback(cwd, true);
  }
  if (!diff || (typeof diff === "string" && diff.trim().length === 0)) {
    throw new Error(
      "No changes to generate a commit message from. Stage changes first.",
    );
  }
  console.debug("[llm-commit-msg] Loading settings");
  const config = vscode.workspace.getConfiguration("llmCommitMsg");
  /** @type {string | undefined} */
  const endpoint = config.get("endpoint");
  /** @type {string | undefined} */
  const model = config.get("model");
  if (!endpoint || !model) {
    throw new Error(
      "LLM Commit Message settings are not configured. Please set endpoint and model in Settings.",
    );
  }
  console.info(
    `[llm-commit-msg] Contacting LLM with details: endpoint=${endpoint} model=${model}`,
  );
  const message = await generateCommitMessageWithLLM(endpoint, model, diff);
  console.debug("[llm-commit-msg] Applying message");
  if (repo?.inputBox) {
    repo.inputBox.value = message;
    console.info(
      "[llm-commit-msg] Commit message applied to Source Control input box.",
    );
  } else {
    await vscode.env.clipboard.writeText(message);
    vscode.window.showInformationMessage(
      "Commit message copied to clipboard (no repository input box found).",
    );
    console.info(
      "[llm-commit-msg] Commit message copied to clipboard (no input box).",
    );
  }
}

/**
 * Activate the extension.
 *
 * @param {vscode.ExtensionContext} context VS Code extension context.
 *
 * @returns {void} Nothing.
 */
function activate(context) {
  console.log('Extension "llm-commit-msg" active');

  const disposable = vscode.commands.registerCommand(
    "llm-commit-msg.generateCommitMessage",
    async () => {
      const start = Date.now();
      let errorMsg;

      try {
        await generateAndApplyCommitMessage();
      } catch (error) {
        errorMsg = error instanceof Error ? error.message : String(error);
      }

      const elapsedMs = Date.now() - start;
      const seconds = Math.max(0, Math.round(elapsedMs / 100) / 10);

      if (errorMsg) {
        vscode.window.showErrorMessage(
          `Generate commit message - failure (${seconds}s). Error: ${errorMsg}`,
        );
      } else {
        vscode.window.showInformationMessage(
          `Generate commit message - success (${seconds}s)`,
        );
      }
    },
  );

  context.subscriptions.push(disposable);
}

/**
 * Deactivate the extension.
 *
 * @returns {void} Nothing.
 */
function deactivate() { }

module.exports = {
  activate,
  deactivate,
  // Export internals for testing
  getGitApi,
  getRepositoryDiff,
  generateCommitMessageWithLLM,
  generateAndApplyCommitMessage,
};
