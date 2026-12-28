import type { ReactNode } from 'react';
import { ArrowUpRight, Bell, Bot, ChartNoAxesColumn, Keyboard, Mic, Monitor, Palette, Settings2, SquareArrowUp } from 'lucide-react';
import { t } from './i18n';

const categories = [
  ['Display', Palette], ['Notifications', Bell], ['Voice', Mic], ['Servers', Monitor],
  ['Managed agents', Bot], ['General', Settings2],
] as const;
const destinations = [['Usage', ChartNoAxesColumn], ['Updates', SquareArrowUp], ['Keyboard shortcuts', Keyboard]] as const;
export type Category = typeof categories[number][0];
export function Preferences({ category, select, navigate, sections }: {
  category: Category; select(value: Category): void;
  navigate(page: typeof destinations[number][0]): void; sections: Record<Category, ReactNode>;
}) {
  return <section className="preferences">
    <h2>{t('Settings')}</h2>
    <div className="settings-layout">
      <div className="settings-index" role="group" aria-label={t('Settings')}>
        {categories.map(([name, Icon]) =>
          <button key={name} aria-current={category === name ? 'page' : undefined} onClick={() => select(name)}>
            <Icon/>{t(name)}</button>)}
        <hr/>
        {destinations.map(([name, Icon]) =>
          <button key={name} onClick={() => navigate(name)}><Icon/>{t(name === 'Usage' ? 'Usage and quota' : name)}<ArrowUpRight/></button>)}
      </div>
      <div className="form settings-panel" key={category}>{sections[category]}</div>
    </div>
  </section>;
}
