import { productName } from '@/assets/brand/brand';
import { AgenTeamBrandMarkIcon } from '@/components/icons';

export function ProductWordmark({ name = productName, showMark = true }: {
  name?: string;
  showMark?: boolean;
}) {
  if (name !== productName) return <span>{name}</span>;

  return (
    <span className="agenteam-wordmark" role="img" aria-label={name}>
      {showMark && <AgenTeamBrandMarkIcon aria-hidden="true" className="agenteam-wordmark-icon" />}
      <span aria-hidden="true">AGEN<span className="agenteam-wordmark-accent">T</span>EA<span className="agenteam-wordmark-tail">M</span></span>
    </span>
  );
}
