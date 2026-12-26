/**
 * Convert a Hugging Face model to GGUF format using Docker
 * Uses the official llama.cpp image; no local llama.cpp installation needed
 * Requires a running Docker daemon selected by the process environment and
 * Docker context configuration. Pulls the image if it is missing, streams
 * conversion output, and removes the container when finished or interrupted.
 * Model and output directories must be accessible on the Docker daemon's host.
 *
 * Usage: node convert-to-gguf.ts <model_dir> <output.gguf> [quantization]
 *
 * Arguments:
 *   model_dir     Path to Hugging Face model directory (contains model.safetensors)
 *   output.gguf   Output path for the GGUF file
 *   quantization  Quantization type (default: q8_0)
 *                 Options: f32, f16, bf16, q8_0, q4_0, q4_1, q5_0, q5_1
 *
 * Examples:
 *   node convert-to-gguf.ts ./qwen3-sql-final ./qwen3-sql.gguf
 *   node convert-to-gguf.ts ./qwen3-sql-final ./qwen3-sql-q4.gguf q4_0
 */
import { Docker } from '@zukhruf/docker';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const DOCKER_IMAGE = 'ghcr.io/ggml-org/llama.cpp:full';

async function main() {
  const { values, positionals: args } = parseArgs({
    options: { help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });

  if (args.length < 2 || values.help) {
    console.log(`
Convert a Hugging Face model to GGUF format using Docker

Requires a running Docker daemon. Uses the process environment and Docker
context configuration to select it. The llama.cpp image is pulled if missing.
Model and output directories must be accessible on the Docker daemon's host.
Conversion output streams to the terminal. A nonzero container exit code fails
the conversion. The container is removed when finished or interrupted with Ctrl-C.

Usage: node convert-to-gguf.ts <model_dir> <output.gguf> [quantization]

Arguments:
  model_dir     Path to Hugging Face model directory
  output.gguf   Output path for the GGUF file
  quantization  Quantization type (default: q8_0)
                Options: f32, f16, bf16, q8_0, q4_0, q4_1, q5_0, q5_1

Examples:
  node convert-to-gguf.ts ./qwen3-sql-final ./qwen3-sql.gguf
  node convert-to-gguf.ts ./qwen3-sql-final ./qwen3-sql-q4.gguf q4_0
`);
    process.exit(args.length < 2 ? 1 : 0);
  }

  const [modelDir, outputFile, quantType = 'q8_0'] = args;

  // Validate model directory
  if (!existsSync(modelDir)) {
    console.error(`Error: Model directory not found: ${modelDir}`);
    process.exit(1);
  }

  // Ensure output directory exists
  const outputDir = dirname(resolve(outputFile));
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  const modelPath = resolve(modelDir);
  const outputPath = resolve(outputDir);
  const outputName = basename(outputFile);

  console.log('Converting model to GGUF format...');
  console.log(`  Input:  ${modelPath}`);
  console.log(`  Output: ${outputPath}/${outputName}`);
  console.log(`  Quantization: ${quantType}`);
  console.log('');

  // The first Ctrl-C stops and removes the container; a second one ends the process.
  const interrupt = new AbortController();
  process.once('SIGINT', () =>
    interrupt.abort(new Error('The conversion was interrupted')),
  );
  const { signal } = interrupt;

  await using docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
    signal,
  });
  if (!(await docker.images.inspect(DOCKER_IMAGE, { signal }))) {
    console.log(`Pulling ${DOCKER_IMAGE}...`);
    await docker.images.pull(DOCKER_IMAGE, { signal });
  }
  await using container = await docker.containers.create(
    {
      Image: DOCKER_IMAGE,
      Cmd: [
        'python3',
        '/app/convert_hf_to_gguf.py',
        '/model',
        '--outfile',
        `/output/${outputName}`,
        '--outtype',
        quantType,
      ],
      HostConfig: {
        Binds: [`${modelPath}:/model:ro`, `${outputPath}:/output`],
      },
    },
    { signal },
  );
  const output = await container.attach({ signal });
  await container.start({ signal });
  for await (const { stream, data } of output) {
    (stream === 'stdout' ? process.stdout : process.stderr).write(data);
  }
  const exitCode = await output.exitCode;
  if (exitCode !== 0) {
    throw new Error(`The conversion exited with code ${exitCode}`);
  }

  console.log('');
  console.log(`Done! GGUF model saved to: ${outputPath}/${outputName}`);
}

try {
  await main();
} catch (err: unknown) {
  console.error('Conversion failed:', Error.isError(err) ? err.message : err);
  process.exit(1);
}
