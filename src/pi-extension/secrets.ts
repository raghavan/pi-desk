/**
 * Places that hold secrets, which stay closed to reading even when Pi may
 * read anywhere on this Mac ("read anywhere", see `policy.ts`).
 *
 * Two kinds of rule, both pure and both about where a path really is:
 *  - folders and files in the home folder that hold keys and logins by
 *    convention (`~/.ssh`, `~/.aws`, the keychains, Pi's own login file);
 *  - file names that mean "a secret" wherever they are (`.env`, `*.pem`,
 *    `id_rsa`, `credentials.json`).
 *
 * They apply only outside the thread's own folders. Inside a folder you gave
 * the thread, Pi reads as it always did: a project's own `.env` is the
 * project's business.
 *
 * This is a list of names, not a guarantee. A secret in a file called
 * `notes.txt` is not recognised, and anything a shell command reads is not
 * judged here at all.
 */
import { basename, join, sep } from "node:path";

/** Under the home folder: closed whole. */
const HOME_FOLDERS = [
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".password-store",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  ".config/things-sync",
  ".local/share/keyrings",
  "Library/Keychains",
  "Library/Cookies",
  "Library/Application Support/1Password",
  "Library/Application Support/Bitwarden",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Firefox",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Arc",
  "Library/Safari",
  "Library/Mail",
  "Library/Messages",
];

/** Under the home folder: single files. */
const HOME_FILES = [".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", ".my.cnf", ".pi/agent/auth.json", ".claude.json", ".config/hub"];

/** File names that are secrets wherever they lie. Matched against the last part of the path, lower-cased. */
const NAMES: readonly RegExp[] = [
  /^\.env(\..+)?$/,
  /^\.secrets?(\..+)?$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ovpn)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/,
  /^credentials(\.(json|ya?ml|toml|ini|csv))?$/,
  /^secrets?(\.(json|ya?ml|toml|ini|env|txt))?$/,
  /^auth\.json$/,
  /^\.htpasswd$/,
  /^(service[-_]?account|client[-_]?secret).*\.json$/,
  /token(s)?\.(json|txt)$/,
];
/** Not secrets, though they match above: the examples a repository ships. */
const EXAMPLES = /\.(example|sample|template|dist)$/;

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The places in the home folder that hold keys and logins, as full paths: what a command run "without your
 * logins" may not read (`sandbox.ts`). The same list the reading tools go by, less the rules about file names.
 */
export function loginPlaces(home: string): { folders: string[]; files: string[] } {
  return { folders: HOME_FOLDERS.map((folder) => join(home, folder)), files: HOME_FILES.map((file) => join(home, file)) };
}

/** Why `real` (a real, absolute path) may not be read from outside the thread's folders, or null when it may. */
export function secretReason(real: string, home: string): string | null {
  for (const folder of HOME_FOLDERS) if (within(real, join(home, folder))) return `~/${folder} holds keys or logins`;
  for (const file of HOME_FILES) if (within(real, join(home, file))) return `~/${file} holds a login`;
  const name = basename(real).toLowerCase();
  if (!EXAMPLES.test(name) && NAMES.some((pattern) => pattern.test(name))) return `a file named "${basename(real)}" is taken to hold a secret`;
  return null;
}

/**
 * Does the folder `real` have a closed place somewhere inside it? A search
 * (`grep`, `find`) of such a folder would read into that place, so it is
 * refused and a narrower folder asked for. The home folder and everything
 * above it are such folders.
 */
export function containsSecrets(real: string, home: string): boolean {
  return [...HOME_FOLDERS, ...HOME_FILES].some((entry) => within(join(home, entry), real));
}
