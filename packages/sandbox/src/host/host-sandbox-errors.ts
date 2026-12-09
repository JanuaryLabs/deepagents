/** A host sandbox refused or failed an operation, whichever sandboxer confines it. */
export class HostSandboxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HostSandboxError';
  }
}

/**
 * The sandboxer cannot confine a command on this host: its package does not
 * load, or the host refused to run a sandboxed command, as Linux without
 * bubblewrap or without user namespaces (default Docker security, Ubuntu
 * 24.04's AppArmor restriction) refuses MXC.
 */
export class HostSandboxNotAvailableError extends HostSandboxError {
  /** The name of the sandboxer that cannot run here, such as `mxc`. */
  readonly sandbox: string;

  constructor(
    sandboxer: { readonly name: string; readonly requirements: string },
    detail: string,
    options?: ErrorOptions,
  ) {
    super(
      `The ${sandboxer.name} sandbox cannot run a sandboxed command on this host: ${detail.replace(/[\s.]+$/, '')}. It needs ${sandboxer.requirements}.`,
      options,
    );
    this.name = 'HostSandboxNotAvailableError';
    this.sandbox = sandboxer.name;
  }
}
