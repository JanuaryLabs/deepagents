import { ContainerSandboxError } from '../container-sandbox-errors.ts';

export class DockerSandboxError extends ContainerSandboxError {
  constructor(message: string, containerId?: string) {
    super(message, containerId);
    this.name = 'DockerSandboxError';
  }
}

export class DockerNotAvailableError extends DockerSandboxError {
  constructor() {
    super('Docker is not available. Ensure Docker daemon is running.');
    this.name = 'DockerNotAvailableError';
  }
}

export class ContainerCreationError extends DockerSandboxError {
  readonly image: string;
  override cause?: Error;

  constructor(message: string, image: string, cause?: Error) {
    super(`Failed to create container from image "${image}": ${message}`);
    this.name = 'ContainerCreationError';
    this.image = image;
    this.cause = cause;
  }
}

export class VolumePathError extends DockerSandboxError {
  readonly source: string;
  readonly containerPath: string;
  readonly reason: string;

  constructor(source: string, containerPath: string, reason: string) {
    super(
      `Invalid Docker volume path "${source}" -> "${containerPath}": ${reason}`,
    );
    this.name = 'VolumePathError';
    this.source = source;
    this.containerPath = containerPath;
    this.reason = reason;
  }
}

export class VolumeInspectError extends DockerSandboxError {
  readonly volume: string;
  readonly reason: string;

  constructor(volume: string, reason: string) {
    super(`Failed to inspect Docker volume "${volume}": ${reason}`);
    this.name = 'VolumeInspectError';
    this.volume = volume;
    this.reason = reason;
  }
}

export class VolumeCreateError extends DockerSandboxError {
  readonly volume: string;
  readonly reason: string;

  constructor(volume: string, reason: string) {
    super(`Failed to create Docker volume "${volume}": ${reason}`);
    this.name = 'VolumeCreateError';
    this.volume = volume;
    this.reason = reason;
  }
}

export class VolumeRemoveError extends DockerSandboxError {
  readonly volume: string;
  readonly reason: string;

  constructor(volume: string, reason: string) {
    super(`Failed to remove Docker volume "${volume}": ${reason}`);
    this.name = 'VolumeRemoveError';
    this.volume = volume;
    this.reason = reason;
  }
}

export class DockerfileBuildError extends DockerSandboxError {
  readonly stderr: string;

  constructor(stderr: string) {
    super(`Dockerfile build failed: ${stderr}`);
    this.name = 'DockerfileBuildError';
    this.stderr = stderr;
  }
}

export class ComposeStartError extends DockerSandboxError {
  readonly composeFile: string;
  readonly stderr: string;

  constructor(composeFile: string, stderr: string) {
    super(`Docker Compose failed to start: ${stderr}`);
    this.name = 'ComposeStartError';
    this.composeFile = composeFile;
    this.stderr = stderr;
  }
}
