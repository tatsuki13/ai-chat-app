import { readFile } from "node:fs/promises";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const args=process.argv.slice(2),values={};
try {
  for(let i=0;i<args.length;i+=2) {
    const key=args[i]; if(!["--detected","--reference","--unit","--tolerance-ms"].includes(key) || !args[i+1] || args[i+1].startsWith("--") || Object.hasOwn(values,key)) throw new Error("Invalid evaluation arguments"); values[key]=args[i+1];
  }
  if(!values["--detected"] || !values["--reference"] || !["cycle","bout"].includes(values["--unit"])) throw new Error("Use --detected FILE --reference FILE --unit cycle|bout [--tolerance-ms 300]");
  const read=async file=>{const json=JSON.parse(await readFile(file,"utf8"));if(!Array.isArray(json)&&json.countUnit!==undefined&&json.countUnit!==values["--unit"]) throw new Error("Document count unit does not match requested evaluation");return Array.isArray(json)?json:json.events;};
  const detected=await read(values["--detected"]),reference=await read(values["--reference"]);
  const {evaluateNodEvents}=tsLoader()("lib/nonverbal/nod-evaluation.ts");
  const result=evaluateNodEvents(detected,reference,{countUnit:values["--unit"],toleranceMs:values["--tolerance-ms"]===undefined?300:Number(values["--tolerance-ms"])});
  process.stdout.write(JSON.stringify(result,null,2)+"\n");
} catch(error) { console.error(error instanceof Error?error.message:"Evaluation failed");process.exitCode=1; }
