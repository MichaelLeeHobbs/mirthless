// A server reduced to its startup redeploy, with crash recovery. Runs until it is killed, or until
// the test that started it is gone and its stdin with it. A line on stdin is the signal that
// someone stops it, as far as that gets before the process is ended by force.

process.stdin.on('end', () => { process.exit(1); });
process.stdin.on('data', () => {
  void import('../../../src/engine.js').then(({ getEngine }) => getEngine().serverStops(true)).then(() => { process.stdout.write('stopping\n'); });
});

const { DeploymentService } = await import('../../../src/services/deployment.service.js');
process.stdout.write('loaded\n');

const deployed = await DeploymentService.autoDeployChannels();
process.stdout.write(deployed.ok ? 'deployed\n' : `failed: ${deployed.error.message}\n`);
