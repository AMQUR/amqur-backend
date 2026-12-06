import { createConnection } from 'node:net';
import SftpClient from 'ssh2-sftp-client';
import { SftpGoClient } from './sftpgo-client';

jest.mock('node:net', () => ({ createConnection: jest.fn() }));
jest.mock('ssh2-sftp-client');

describe('SftpGoClient read deadlines', () => {
  it('bounds the entire connect including a stalled SFTP subsystem response', async () => {
    const destroy = jest.fn();
    jest.mocked(createConnection).mockReturnValue({ destroy } as never);
    jest.mocked(SftpClient).mockImplementation(
      () =>
        ({
          connect: () => new Promise<never>(() => undefined),
        }) as never,
    );
    const client = new SftpGoClient({
      host: 'sftp.example.test',
      port: 2022,
      username: 'reader',
      password: 'fixture',
      hostFingerprintSha256: 'fixture',
      readyTimeoutMs: 5,
    });

    await expect(client.list('/chevy/new')).rejects.toThrow(
      'sftp_connect_timeout',
    );
    expect(destroy).toHaveBeenCalled();
    await expect(client.dispose()).resolves.toBeUndefined();
  });

  it('sets the ED25519 algorithm and destroys a stalled peer socket', async () => {
    const destroy = jest.fn();
    jest.mocked(createConnection).mockReturnValue({ destroy } as never);
    const connect = jest.fn().mockResolvedValue({});
    const pending = () => new Promise<never>(() => undefined);
    jest.mocked(SftpClient).mockImplementation(
      () =>
        ({
          connect,
          list: pending,
          end: pending,
        }) as never,
    );
    const client = new SftpGoClient({
      host: 'sftp.example.test',
      port: 2022,
      username: 'reader',
      password: 'fixture',
      hostFingerprintSha256: 'fixture',
      operationTimeoutMs: 5,
    });

    await expect(client.list('/chevy/new')).rejects.toThrow(
      'sftp_list_timeout',
    );
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        algorithms: { serverHostKey: ['ssh-ed25519'] },
      }),
    );
    expect(destroy).toHaveBeenCalled();
    await expect(client.dispose()).rejects.toThrow('sftp_close_timeout');
    await expect(client.dispose()).resolves.toBeUndefined();
  });
});
