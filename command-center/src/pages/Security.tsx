import { useState } from 'react';
import { confirmMfa, isMfaCurrentCodeRequired, logout, setupMfa } from '../api';
import { Card, ErrorNote } from '../ui';

export function Security({ required }: { required: boolean }) {
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Replacing an authenticator that is already enrolled: the server asks for the current code.
  const [needsCurrent, setNeedsCurrent] = useState(false);
  const [currentCode, setCurrentCode] = useState('');
  const start = async (current?: string) => {
    setError(null);
    try {
      setSetup(await setupMfa(current));
      setNeedsCurrent(false);
      setCurrentCode('');
    } catch (e) {
      if (isMfaCurrentCodeRequired(e)) {
        setNeedsCurrent(true);
        if (current) setError('That code was not accepted. Enter your current authenticator code or a recovery code.');
      } else setError(e instanceof Error ? e.message : 'Request failed');
    }
  };
  return (
    <div className="page">
      <h1>Security</h1>
      {required && !codes && <p className="banner banner--warn">Your role requires two-factor authentication before you can use the Command Center.</p>}
      <Card title="Two-factor authentication (authenticator app)">
        {!setup && !codes && !needsCurrent && (
          <button className="btn btn--primary" onClick={() => void start()}>
            Set up authenticator
          </button>
        )}
        {!setup && !codes && needsCurrent && (
          <div className="stack">
            <p>
              Two-factor authentication is already on for this account. To replace your authenticator, enter the current 6-digit code from it, or one
              of your recovery codes.
            </p>
            <label>
              Current code or recovery code
              <input autoComplete="one-time-code" value={currentCode} onChange={(e) => setCurrentCode(e.target.value)} />
            </label>
            <button className="btn btn--primary" disabled={!currentCode.trim()} onClick={() => void start(currentCode)}>
              Continue
            </button>
          </div>
        )}
        {setup && !codes && (
          <div className="stack">
            <p>Add this key in your authenticator app (Google Authenticator, 1Password, Authy…), then enter the 6-digit code.</p>
            <code className="secret">{setup.secret.replace(/(.{4})/g, '$1 ')}</code>
            <a href={setup.otpauthUri}>Open in authenticator app</a>
            <label>
              Code
              <input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} />
            </label>
            <button className="btn btn--primary" onClick={async () => setCodes(await confirmMfa(code).catch((e) => (setError(String(e.message)), null)))}>
              Confirm
            </button>
          </div>
        )}
        {codes && (
          <div className="stack">
            <p>
              <strong>Save these recovery codes now.</strong> Each works once if you lose your device. They won’t be shown again.
            </p>
            <ul className="codes">
              {codes.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
            <a className="btn" href="#/home">
              Continue
            </a>
          </div>
        )}
        <ErrorNote error={error} />
      </Card>
      <Card title="Sessions">
        <button className="btn" onClick={() => void logout(true)}>
          Sign out of all devices
        </button>
      </Card>
    </div>
  );
}
