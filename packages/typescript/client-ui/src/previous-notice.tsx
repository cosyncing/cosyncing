import { useEffect } from 'react';
import { X } from 'lucide-react';
import type { PreviousResult } from '@cosyncing/client-core';
import { formatMessage, t } from './i18n';

export function PreviousNotice({ servers, close }: { servers: PreviousResult['servers']; close(): void }) {
  useEffect(() => {
    const timer = setTimeout(close, 4000);
    return () => clearTimeout(timer);
  }, [servers]);
  const count = servers.length;
  const title = count === 1 ? t('1 server added from the previous app') : formatMessage('{count} servers added from the previous app', { count });
  const names = servers.map(({ name, needsSignIn }) => needsSignIn ? formatMessage('{name} needs you to sign in again', { name }) : name);
  return <div className="toast" role="status">{title} · {names.join(', ')}
    <button title={t('Dismiss')} onClick={close}><X/></button></div>;
}
