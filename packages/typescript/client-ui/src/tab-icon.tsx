import { ArrowDownToLine, Bell, CalendarClock, Layers, LayoutPanelLeft, Settings, SquareArrowUp } from 'lucide-react';
import { pageOf, sessionRef, type Page } from '@cosyncing/client-core';
import { AgentMark } from './session-list';

const icons = {
  Overview: LayoutPanelLeft, Notifications: Bell, Settings, 'All servers': Layers,
  'Scheduled sends': CalendarClock, Transfers: ArrowDownToLine, Updates: SquareArrowUp,
} satisfies Record<Page, typeof Bell>;

export function TabIcon({ tab }: { tab: string }) {
  const page = pageOf(tab);
  if (!page) return <AgentMark tool={sessionRef(tab)!.tool}/>;
  const Icon = icons[page];
  return <Icon/>;
}
