// ─── Stored enrollments ───────────────────────────────────────────────
//
// An agent that enrolled by code has two files on this machine: a JSON file
// with public values and the private key. `LumoAgent.enroll()` writes them
// and `new LumoAgent()` loads them. The CLI and the other LumoAuth SDKs use
// the same files. sdk-contract/vectors/agent-enrollment.json holds the rules.
//
// Node only (`node:fs`). No function here puts a private key or an
// enrollment code into an error message: an error names the file path.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LumoAuthConfigError, normalizeCustomDomain, readEnv } from '@lumoauth/shared';
import { ClientAssertionSigner } from './client-assertion';
import { jwkThumbprint, type AAuthJwk } from './keys';

/** The JSON file of a stored enrollment. It holds no secret. */
export interface StoredEnrollment {
    version: 1;
    /** The origin of the LumoAuth deployment, without a trailing slash. */
    base_url: string;
    /** The organization slug; `null` with a custom domain. */
    org_id: string | null;
    /** The organization's custom domain; `null` without one. */
    custom_domain: string | null;
    profile: string;
    agent_id: string;
    client_id: string;
    issuer: string;
    token_endpoint: string;
    /** The `kid` of the registered key: its RFC 7638 thumbprint. */
    key_id: string;
    key_alg: 'ES256';
    /** The name of the key file, in the same directory. */
    key_file: string;
    /** What the approver granted at the time of the enrollment. For display. */
    capabilities: string[];
    can_act_on_behalf_of_users: boolean;
    owner_user_id: string | null;
    agent_url: string | null;
    /** RFC 3339 time in UTC. */
    enrolled_at: string;
}

/** Where one enrollment is stored. */
export interface EnrollmentPaths {
    /** The directory of the organization's enrollments. */
    directory: string;
    /** `<profile>.json`. */
    json: string;
    /** `<profile>.key.pem`. */
    key: string;
    profile: string;
}

/** A stored enrollment that was read and checked. */
export interface LoadedEnrollment {
    record: StoredEnrollment;
    /** Signs the client assertions, with `key_id` as `kid`. */
    signer: ClientAssertionSigner;
    paths: EnrollmentPaths;
}

const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The directory of LumoAuth's files on this machine: `home`, else `LUMOAUTH_HOME`, else `~/.lumoauth`. */
export function enrollmentHome(home?: string): string {
    return home || readEnv('LUMOAUTH_HOME') || join(homedir(), '.lumoauth');
}

/**
 * The profile of an enrollment: `profile`, else `LUMOAUTH_AGENT_PROFILE`,
 * else `default`.
 *
 * @throws LumoAuthConfigError for a name that is not 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or a digit.
 */
export function enrollmentProfile(profile?: string): string {
    const name = profile ?? readEnv('LUMOAUTH_AGENT_PROFILE') ?? 'default';
    if (typeof name !== 'string' || !PROFILE.test(name)) {
        throw new LumoAuthConfigError(
            'The enrollment profile must be 1 to 64 letters, digits, ".", "_" or "-", and start with a letter or a digit.',
        );
    }
    return name;
}

/** The directory name of a deployment: the host in lower case, with `:<port>` written as `_<port>`. */
function deploymentName(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new LumoAuthConfigError('The base URL of LumoAuth is not a valid URL.');
    }
    const host = parsed.hostname.toLowerCase();
    return parsed.port ? `${host}_${parsed.port}` : host;
}

/** The address of the organization that an enrollment belongs to. */
export interface EnrollmentAddress {
    baseUrl: string;
    orgId?: string | null;
    customDomain?: string | null;
}

/**
 * The files of one enrollment:
 * `<home>/agents/<deployment>/<organization>/<profile>.json` and
 * `<profile>.key.pem`. With a custom domain the deployment is the domain's
 * host and the organization is `_`.
 */
export function enrollmentPaths(address: EnrollmentAddress, options: { profile?: string; home?: string } = {}): EnrollmentPaths {
    const profile = enrollmentProfile(options.profile);
    const customDomain = normalizeCustomDomain(address.customDomain ?? undefined);
    let deployment: string;
    let organization: string;
    if (customDomain) {
        deployment = deploymentName(customDomain);
        organization = '_';
    } else {
        if (!address.orgId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(address.orgId)) {
            throw new LumoAuthConfigError('An enrollment is stored for one organization: set LUMOAUTH_ORG_ID, or pass orgId.');
        }
        deployment = deploymentName(address.baseUrl);
        organization = address.orgId;
    }
    const directory = join(enrollmentHome(options.home), 'agents', deployment, organization);
    return { directory, json: join(directory, `${profile}.json`), key: join(directory, `${profile}.key.pem`), profile };
}

/** The fingerprint of a key that a person compares: the first 16 characters of the thumbprint, in four groups. */
export function keyFingerprint(thumbprint: string): string {
    return (thumbprint.slice(0, 16).match(/.{1,4}/g) ?? []).join('-');
}

/** A new P-256 key for an enrollment. Its `kid` is its RFC 7638 thumbprint. */
export function newEnrollmentKey(): { signer: ClientAssertionSigner; thumbprint: string; publicJwk: Record<string, string> } {
    const pem = ClientAssertionSigner.generate('ES256').privateKeyPem;
    return enrollmentKeyFromPem(pem);
}

function enrollmentKeyFromPem(pem: string): { signer: ClientAssertionSigner; thumbprint: string; publicJwk: Record<string, string> } {
    const jwk = createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' }) as Record<string, string>;
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') throw new Error('not a P-256 key');
    const thumbprint = jwkThumbprint(jwk as unknown as AAuthJwk);
    return {
        signer: ClientAssertionSigner.fromPem(pem, { keyId: thumbprint, algorithm: 'ES256' }),
        thumbprint,
        // Public members only.
        publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: thumbprint },
    };
}

// ── Writing ───────────────────────────────────────────────────────────

/**
 * Write a file with its final mode: an exclusive create of a temporary file
 * in the same directory, then a rename. The content is never in a file that
 * the group or others can read.
 */
function writePrivateFile(path: string, directory: string, content: string): void {
    const temporary = join(directory, `.${randomBytes(8).toString('hex')}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
        try {
            writeSync(fd, content);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(temporary, path);
    } catch (error) {
        try {
            unlinkSync(temporary);
        } catch {
            // Nothing to remove.
        }
        throw error;
    }
}

/** `true` when both files of the enrollment exist. */
export function hasStoredEnrollment(paths: EnrollmentPaths): boolean {
    return existsSync(paths.json) && existsSync(paths.key);
}

/**
 * Store an enrollment: the key file first, then the JSON file. The
 * directories are created with mode 0700 and the files with mode 0600.
 *
 * @throws LumoAuthConfigError when an enrollment is stored already and `replace` is not set, or when the files cannot be written.
 */
export function writeStoredEnrollment(
    paths: EnrollmentPaths,
    privateKeyPem: string,
    record: StoredEnrollment,
    options: { replace?: boolean } = {},
): void {
    if (!options.replace && existsSync(paths.json)) {
        throw new LumoAuthConfigError(
            `An enrollment is stored already in ${paths.json}. Pass replace: true to enroll again, or delete the two files.`,
        );
    }
    try {
        mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
        writePrivateFile(paths.key, paths.directory, privateKeyPem);
        writePrivateFile(paths.json, paths.directory, `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
        // The system's message names a path and a reason, never the content.
        const reason = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : 'error';
        throw new LumoAuthConfigError(`The enrollment could not be stored in ${paths.directory} (${reason}).`);
    }
}

// ── Reading ───────────────────────────────────────────────────────────

function nonEmpty(value: unknown): value is string {
    return typeof value === 'string' && value !== '';
}

/**
 * Read and check a stored enrollment. Returns `null` when no JSON file
 * exists for the profile.
 *
 * @throws LumoAuthConfigError when the JSON cannot be read, its version is
 *   not 1, a member is missing, the key file is missing, another user owns
 *   the key file, the group or others can read it, or the key does not
 *   match `key_id`. The message names the file and never its content.
 */
export function readStoredEnrollment(paths: EnrollmentPaths): LoadedEnrollment | null {
    if (!existsSync(paths.json)) return null;
    let record: StoredEnrollment;
    try {
        record = JSON.parse(readFileSync(paths.json, 'utf8')) as StoredEnrollment;
    } catch {
        throw new LumoAuthConfigError(`The stored enrollment ${paths.json} cannot be read as JSON. Enroll again with replace: true.`);
    }
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
        throw new LumoAuthConfigError(`The stored enrollment ${paths.json} is not a JSON object. Enroll again with replace: true.`);
    }
    if (record.version !== 1) {
        throw new LumoAuthConfigError(
            `The stored enrollment ${paths.json} has a version that this SDK does not read. Update the SDK, or enroll again with replace: true.`,
        );
    }
    for (const member of ['base_url', 'agent_id', 'issuer', 'token_endpoint', 'key_id', 'key_file'] as const) {
        if (!nonEmpty(record[member])) {
            throw new LumoAuthConfigError(`The stored enrollment ${paths.json} has no ${member}. Enroll again with replace: true.`);
        }
    }
    // A file name in the same directory, never a path.
    if (/[\\/]/.test(record.key_file) || record.key_file === '.' || record.key_file === '..') {
        throw new LumoAuthConfigError(`The stored enrollment ${paths.json} names a key file with a path. key_file must be a file name.`);
    }
    const keyPath = join(paths.directory, record.key_file);
    let stat;
    try {
        stat = statSync(keyPath);
    } catch {
        throw new LumoAuthConfigError(`The key file ${keyPath} of the stored enrollment is missing. Enroll again with replace: true.`);
    }
    if (process.platform !== 'win32') {
        if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
            throw new LumoAuthConfigError(`Another user owns the key file ${keyPath}. An agent loads only a key file of its own user.`);
        }
        if ((stat.mode & 0o077) !== 0) {
            throw new LumoAuthConfigError(`The group or others can read the key file ${keyPath}. Run: chmod 600 ${keyPath}`);
        }
    }
    let key: ReturnType<typeof enrollmentKeyFromPem>;
    try {
        key = enrollmentKeyFromPem(readFileSync(keyPath, 'utf8'));
    } catch {
        // The reason is left out: a parser's message can quote the input.
        throw new LumoAuthConfigError(`The key file ${keyPath} does not hold a P-256 private key in PKCS#8 PEM form.`);
    }
    if (key.thumbprint !== record.key_id) {
        throw new LumoAuthConfigError(
            `The key file ${keyPath} does not hold the key that ${paths.json} names in key_id. Enroll again with replace: true.`,
        );
    }
    return { record, signer: key.signer, paths: { ...paths, key: keyPath } };
}

/**
 * The stored enrollments of a profile in every organization:
 * `<home>/agents/<deployment>/<organization>/<profile>.json`. `baseUrl`
 * limits the search to one LumoAuth deployment.
 */
export function findStoredEnrollments(options: { profile?: string; home?: string; baseUrl?: string } = {}): EnrollmentPaths[] {
    const profile = enrollmentProfile(options.profile);
    const root = join(enrollmentHome(options.home), 'agents');
    const only = options.baseUrl ? deploymentName(options.baseUrl) : undefined;
    const found: EnrollmentPaths[] = [];
    const list = (directory: string): string[] => {
        try {
            return readdirSync(directory, { withFileTypes: true })
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name)
                .sort();
        } catch {
            return [];
        }
    };
    for (const deployment of list(root)) {
        if (only !== undefined && deployment !== only) continue;
        for (const organization of list(join(root, deployment))) {
            const directory = join(root, deployment, organization);
            const json = join(directory, `${profile}.json`);
            if (existsSync(json)) found.push({ directory, json, key: join(directory, `${profile}.key.pem`), profile });
        }
    }
    return found;
}
