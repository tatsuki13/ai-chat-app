import { readFile } from "node:fs/promises";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const args=process.argv.slice(2), values={};
try {
  for(let i=0;i<args.length;i+=2) {
    const key=args[i];
    if (!["--input","--case","--run-id","--role","--parameters"].includes(key) || !args[i+1] || args[i+1].startsWith("--") || Object.hasOwn(values,key)) throw new Error("Invalid arguments");
    values[key]=args[i+1];
  }
  if (!values["--input"] || !values["--run-id"] || !["elder","caregiver"].includes(values["--role"])) throw new Error("Use --input FILE --run-id ID --role elder|caregiver [--case NAME] [--parameters FILE]");
  let input=JSON.parse(await readFile(values["--input"],"utf8"));
  if(values["--case"]) {
    const found=input.cases?.find(item=>item.name===values["--case"]);
    if(!found) throw new Error("Synthetic fixture case not found");
    input={samples:found.samples,parameters:input.parameters};
  }
  const parameters=values["--parameters"] ? JSON.parse(await readFile(values["--parameters"],"utf8")) : {};
  const {replayNods}=tsLoader()("lib/nonverbal/nod-replay.ts");
  const result=replayNods(input,{runId:values["--run-id"],role:values["--role"]},parameters);
  // No files are modified; write stdout to an explicitly selected output if wanted.
  process.stdout.write(JSON.stringify({algorithmVersion:result.algorithmVersion,parameters:result.parameters,events:result.events,diagnostics:result.diagnostics},null,2)+"\n");
} catch(error) { console.error(error instanceof Error ? error.message : "Replay failed"); process.exitCode=1; }
