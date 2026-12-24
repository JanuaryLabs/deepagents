import { ContainerSandboxError } from '../container-sandbox-errors.ts';

export class PackageInstallError extends ContainerSandboxError {
  readonly packages: string[];
  readonly image: string;
  readonly packageManager: 'apk' | 'apt-get';
  readonly stderr: string;

  constructor(
    packages: string[],
    image: string,
    packageManager: 'apk' | 'apt-get',
    stderr: string,
    containerId?: string,
  ) {
    super(
      `Package installation failed for [${packages.join(', ')}] ` +
        `using ${packageManager} on ${image}: ${stderr}`,
      containerId,
    );
    this.name = 'PackageInstallError';
    this.packages = packages;
    this.image = image;
    this.packageManager = packageManager;
    this.stderr = stderr;
  }
}

/**
 * Discriminator for `InstallError`. Most values are fetch sources (`'npm'`,
 * `'pypi'`, `'url'`, `'github-release'`); `'bin'` covers the local-filesystem
 * `BinInstaller` which has no remote source.
 */
export type InstallKind = 'url' | 'npm' | 'pypi' | 'github-release' | 'bin';

export interface InstallErrorOptions {
  /** Logical name of the thing being installed (e.g. `'prettier'`, `'presenterm'`). */
  target: string;
  /** Installer kind (registry, URL, local binary, …). */
  source: InstallKind;
  /** Underlying failure message (typically stderr). */
  reason: string;
  /** Resolved URL when applicable (URL binary / GitHub release). */
  url?: string;
  containerId?: string;
}

export class InstallError extends ContainerSandboxError {
  readonly target: string;
  readonly source: InstallKind;
  readonly reason: string;
  readonly url?: string;

  constructor(opts: InstallErrorOptions) {
    const where =
      opts.url !== undefined && opts.url !== ''
        ? `${opts.source} (${opts.url})`
        : opts.source;
    super(
      `Failed to install "${opts.target}" via ${where}: ${opts.reason}`,
      opts.containerId,
    );
    this.name = 'InstallError';
    this.target = opts.target;
    this.source = opts.source;
    this.reason = opts.reason;
    this.url = opts.url;
  }
}

export class MissingRuntimeError extends ContainerSandboxError {
  readonly runtime: string;
  readonly required: string[];

  constructor(
    runtime: string,
    required: string[],
    details?: string,
    containerId?: string,
  ) {
    const base = `Required runtime "${runtime}" is not installed (needs: ${required.join(', ')}).`;
    super(
      details !== undefined && details !== '' ? `${base} ${details}` : base,
      containerId,
    );
    this.name = 'MissingRuntimeError';
    this.runtime = runtime;
    this.required = required;
  }
}
