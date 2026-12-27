import { ButtonLink } from '@backstage/ui';
import { useLocation } from 'react-router-dom';

/**
 * A link to another view of the plugin page. Views are told apart by the query only, so that they work wherever and
 * in whichever frontend system the page is mounted.
 */
export function ViewLink(props: {
  search: string;
  current: boolean;
  children: string;
}) {
  const { pathname } = useLocation();
  return (
    <ButtonLink
      href={`${pathname}${props.search}`}
      size="small"
      variant={props.current ? 'primary' : 'tertiary'}
      aria-current={props.current ? 'page' : undefined}
    >
      {props.children}
    </ButtonLink>
  );
}
