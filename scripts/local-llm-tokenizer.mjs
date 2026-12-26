import { readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

// Explicit foreground helper. Reads installed local weights; never pulls models or changes Ollama.
if (process.argv.includes('--help')) {
  console.info('Usage: node scripts/local-llm-tokenizer.mjs [--port 11435]\nCPU/mmap, no warmup; Ctrl+C stops only this helper. Requires an installed Gemma26 GGUF and local llama-server.');
} else {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--port')) throw new Error('invalid_tokenizer_arguments');
  const port = Number(args[1] ?? 11435);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || [11434,55432,55433,3000].includes(port)) throw new Error('invalid_tokenizer_port');
  const models = process.env.OLLAMA_MODELS || join(homedir(), '.ollama/models');
  const manifest = await readFile(join(models, 'manifests/registry.ollama.ai/library/gemma4/26b-a4b-it-q4_K_M'));
  const model = JSON.parse(manifest).layers.find(layer => layer.mediaType === 'application/vnd.ollama.image.model');
  if (!/^sha256:[a-f0-9]{64}$/.test(model?.digest ?? '')) throw new Error('local_model_layer_missing');
  const binary = process.env.LOCAL_LLAMA_SERVER || join(homedir(), '.local/lib/ollama/llama-server');
  const path = join(models, 'blobs', model.digest.replace(':','-')); await access(binary); await access(path);
  console.info(JSON.stringify({ tokenizerUrl: `http://127.0.0.1:${port}`, manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    modelLayerDigest: model.digest, note: 'Set ACP_OLLAMA_TOKENIZER_DIGEST to the verified /api/tags digest for these same weights. Verify template counts against actual prompt_eval_count.' }));
  const child = spawn(binary, ['--model',path,'--host','127.0.0.1','--port',String(port),'--n-gpu-layers','0','--ctx-size','512','--parallel','1','--no-warmup','--fit','off'],{stdio:'inherit'});
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>child.kill(signal));
  child.once('error',()=>{console.error('tokenizer_launch_failed');process.exitCode=1});
  child.once('close',code=>{process.exitCode=code??1});
}
