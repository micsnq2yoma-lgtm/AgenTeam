// Local Claude Code stand-in. Reads only stdin and launches no provider CLI.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import process from 'node:process';

const out = frame => console.log(JSON.stringify(frame));
let n = 0;
out({type:'system',subtype:'init',session_id:'session-cc-pid',model:'opus',tools:[]});
createInterface({input:process.stdin}).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type !== 'user') return;
  if (line.includes('crash-now')) process.exit(7);
  const result = process.pid + '-' + (++n);
  if (line.includes('updated MCP')) {
    const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], {stdio:'ignore', windowsHide:true});
    writeFileSync('cc-helper.pid', String(helper.pid));
  }
  if (n === 1) {
    const stream = event => out({type:'stream_event',event});
    stream({type:'content_block_start',index:0,content_block:{type:'text',text:''}});
    stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:result}});
    stream({type:'content_block_stop',index:0});
    stream({type:'message_stop'});
  }
  const terminal = {type:'result',uuid:result,subtype:'success',result,usage:{input_tokens:n,output_tokens:n+1}};
  out(terminal);
  if (n === 2) out(terminal);
});
