const os = require('os');

// Apple's M3 and later chips have a hardware AV1 decoder; M1/M2 and Intel Macs don't.
function chipInfo() {
  const model = (os.cpus()[0] && os.cpus()[0].model) || '';
  const m = model.match(/Apple M(\d+)/);
  return {
    model,
    appleSilicon: process.platform === 'darwin' && process.arch === 'arm64',
    hwAv1: m ? Number(m[1]) >= 3 : false,
  };
}

module.exports = { chipInfo };
