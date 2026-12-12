import {createPublicKey, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';

// Ed25519 release key also embedded in Chromium's personal_local_updater.cc.
const releaseKey = createPublicKey({
  key: Buffer.from(
      '302a300506032b6570032100' +
      'ce7fd7f50638ee0f87483301a5d0ed55504f44c522c4129f462c627a14b9bf67',
      'hex'),
  format: 'der',
  type: 'spki',
});

try {
  const [manifestPath, expectedTag] = process.argv.slice(2);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  const {product, tag, build_revision: revision, signature_ed25519: signature} = manifest;
  const installer = manifest.artifacts?.installer_exe;
  if (product !== 'hrenovium' || manifest.verified !== true ||
      manifest.launch_test_passed !== true || manifest.installed !== false ||
      typeof tag !== 'string' || !/^\d+\.\d+\.\d+\.\d+-\d+\.\d+$/.test(tag) ||
      (expectedTag !== tag && expectedTag !== tag + '-r' + revision) ||
      !Number.isSafeInteger(revision) || revision < 1 ||
      typeof installer?.file !== 'string' || !/^[\w .-]+\.exe$/i.test(installer.file) ||
      typeof installer.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(installer.sha256) ||
      typeof signature !== 'string' || !/^[0-9a-f]{128}$/i.test(signature) ||
      (installer.url !== undefined &&
       (typeof installer.url !== 'string' || /[\r\n]/.test(installer.url)))) {
    throw new Error('Некорректные данные манифеста HrenOvium.');
  }
  const sha256 = installer.sha256.toLowerCase();
  const payload = [product, tag, revision, installer.file, sha256, installer.url ?? ''].join('\n');
  if (!verify(null, Buffer.from(payload), releaseKey, Buffer.from(signature, 'hex'))) {
    throw new Error('Подпись манифеста HrenOvium не подтверждена.');
  }
  process.stdout.write(JSON.stringify({file: installer.file, sha256}));
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
