// decoder_worker.js
import { VideoDecoder } from '../core/decoder.js';

console.log("Worker started");
let vddc = null;
const inbox = [];          // messages that arrive before WASM is ready

function handle(e) {
    if (e.data.type === 'decode') {
        const frames = [];
        try {
            vddc.decode(e.data.segment, frames);
            postMessage({ type: 'decoded', id: e.data.id, gen: e.data.gen, order: e.data.order, frames });
        } catch (err) {
            postMessage({ type: 'decode-error', id: e.data.id, gen: e.data.gen, order: e.data.order,
                msg: String(err), stack: err && err.stack });
        }
    }
}

async function init() {
    vddc = await VideoDecoder.create();
    postMessage({ type: 'ready' });
    while (inbox.length) handle(inbox.shift());
}

init();

onmessage = (e) => {
    if (!vddc) { inbox.push(e); return; }
    handle(e);
};