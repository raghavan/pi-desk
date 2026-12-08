/**
 * Help → Sign In to a Model Provider…
 *
 * Pi signs in to a model provider from a terminal (`pi auth login <provider>`):
 * it opens the provider's page in your browser, or asks for an API key. Someone
 * who installed the app from a download has no `pi` command, so the app writes
 * a small Terminal script that runs the Pi inside the app, and opens it.
 * The sign-in itself is Pi's: the app never sees the credentials, which Pi
 * keeps in ~/.pi/agent/auth.json.
 */

export const DEFAULT_PROVIDER = "openai-codex";

/** Quote for a POSIX shell: inside single quotes nothing is special but the quote itself. */
export const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The script. `node` is the program that runs Pi (the app's helper in its plain
 * Node mode, or the Node the launcher gave); `cli` is Pi's entry point.
 */
export function signInScript(node: string, cli: string, nodeIsElectron: boolean): string {
  const run = `${nodeIsElectron ? "ELECTRON_RUN_AS_NODE=1 " : ""}${shellQuote(node)} ${shellQuote(cli)}`;
  return `#!/bin/sh
# Written by Pi Desk (Help → Sign In to a Model Provider…). Safe to delete.
clear
echo "Pi Desk: sign in to the model provider Pi will use."
echo
printf "Provider [${DEFAULT_PROVIDER}]: "
read provider
provider=\${provider:-${DEFAULT_PROVIDER}}
case "$provider" in
  *[!a-zA-Z0-9._-]*) echo "That is not a provider name."; exit 1 ;;
esac
${run} auth login "$provider" && ${run} auth check --provider "$provider"
echo
echo "You can close this window and go back to Pi Desk."
`;
}
