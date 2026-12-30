import type { ReactNode } from 'react';
import { ArrowBigUp, ArrowDown, ArrowLeft, ArrowRight, ArrowRightToLine, ArrowUp, Command, CornerDownLeft, Delete, Mouse, MousePointerClick, Option } from 'lucide-react';
import { t } from './i18n';

export const mac = /Mac/.test(navigator.platform);
// A Mac prints its symbol on the key. Other keyboards print the word too.
const caps: Record<string, [icon: ReactNode, name: string]> = {
  Shift: [<ArrowBigUp/>, 'Shift'], Enter: [<CornerDownLeft/>, 'Enter'], Tab: [<ArrowRightToLine/>, 'Tab'],
  '←': [<ArrowLeft/>, ''], '→': [<ArrowRight/>, ''], '↑': [<ArrowUp/>, ''], '↓': [<ArrowDown/>, ''], Click: [<MousePointerClick/>, 'Click'], Wheel: [<Mouse/>, 'Wheel'],
  ...(mac ? { Ctrl: [<Command/>, 'Command'], Alt: [<Option/>, 'Option'], Delete: [<Delete/>, 'Delete'] } satisfies Record<string, [ReactNode, string]> : {}),
};
const spoken: Record<string, string> = { '←': 'Left arrow', '→': 'Right arrow', '↑': 'Up arrow', '↓': 'Down arrow' };

// 'Ctrl Shift P' is one shortcut. ' | ' separates two that do the same.
// Menus are narrow and show the symbol alone.
export function Keys({ of, wide }: { of: string; wide?: boolean }) {
  return <span className={wide ? 'keys wide' : 'keys'}>{of.split(' | ').map((shortcut, i) => <span key={shortcut}>
    {i > 0 && <small>{t('or')}</small>}
    {shortcut.split(' ').map((key, k) => {
      const cap = caps[key];
      const mouse = key === 'Click' || key === 'Wheel';
      const word = cap && (mouse ? t(cap[1]) : cap[1]);
      const text = cap && wide && word && (!mac || mouse);
      return <kbd key={k} role={cap && !text ? 'img' : undefined} aria-label={cap && !text ? word || t(spoken[key]!) : undefined}>
        {cap ? <>{cap[0]}{text && word}</> : key}</kbd>;
    })}</span>)}</span>;
}
