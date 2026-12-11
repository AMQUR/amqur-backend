/**
 * What a shopper is told once their contact request is saved as a lead. "On its way" is said
 * only when a delivery to the store was actually queued; a saved lead with no delivery route
 * is called saved, with the store's verified phone when one is on file. Neither wording says
 * the store has received, read or confirmed anything.
 */
export function leadHandoffLine(
  lang: 'en' | 'es',
  o: {
    firstName: string;
    storeName: string | null;
    via: 'phone' | 'email';
    /** A delivery to the store is queued, sent or acknowledged for this lead. */
    queued: boolean;
    /** The store's verified phone, when known. Never invented. */
    phone: string | null;
  },
): string {
  if (lang === 'es') {
    const team = `el equipo${o.storeName ? ` de ${o.storeName}` : ''}`;
    if (o.queued)
      return `Gracias, ${o.firstName}. Su solicitud va en camino a${team.slice(1)}, y le darán seguimiento ${o.via === 'phone' ? 'por teléfono' : 'por correo'}.`;
    return `Gracias, ${o.firstName}. Guardé su solicitud para ${team}. Aún no puedo confirmar que la hayan recibido${o.phone ? `, así que lo más seguro es llamar al ${o.phone}` : ''}.`;
  }
  const team = o.storeName ? `${o.storeName}'s team` : 'the team';
  if (o.queued)
    return `Thanks, ${o.firstName}. Your request is on its way to ${team}, and they'll follow up ${o.via === 'phone' ? 'by phone' : 'by email'}.`;
  return `Thanks, ${o.firstName}. I've saved your request for ${team}. I can't confirm it has reached them yet${o.phone ? `, so the surest way is to call ${o.phone}` : ''}.`;
}

/**
 * What a shopper is told when their submission matched a request the store was already handed
 * (cross-conversation duplicate, docs/LEAD_DEDUPE.md). Nothing new was sent, so it never says
 * a request is on its way: the store already has the earlier one and the details were added.
 */
export function leadDuplicateLine(
  lang: 'en' | 'es',
  o: { firstName: string; storeName: string | null },
): string {
  const name = o.firstName ? `, ${o.firstName}` : '';
  if (lang === 'es') {
    const team = `El equipo${o.storeName ? ` de ${o.storeName}` : ''}`;
    return `Gracias${name}. ${team} ya tiene su solicitud anterior, así que agregué estos detalles a esa solicitud en lugar de enviar una segunda.`;
  }
  const team = o.storeName ? `${o.storeName}'s team` : 'The team';
  return `Thanks${name}. ${team} already has your earlier request, so I added these details to it instead of sending a second one.`;
}
