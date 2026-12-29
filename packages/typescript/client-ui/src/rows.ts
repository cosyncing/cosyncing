import { useLayoutEffect, useRef, useState } from 'react';

export function useRows(top: number, left = 0) {
  const view = useRef<HTMLDivElement>(null);
  const [area, resize] = useState({ top, left, height: 0, width: 0 });
  useLayoutEffect(() => {
    const el = view.current!;
    el.scrollTo(left, top);
    const measure = () => {
      if (el.clientWidth) resize({ top: el.scrollTop, left: el.scrollLeft, height: el.clientHeight, width: el.clientWidth });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure);
    measure();
    return () => { observer.disconnect(); el.removeEventListener('scroll', measure); };
  }, []);
  return { view, ...area };
}
