// The OneOfficeAutomation sites, for the "More sites" menu in the rail (list item 15, 12 Dec 2026). This is the ONLY
// place the frame links from one portal to another: the same six for everyone, the current one ticked, and the main
// site last. Page text, footers and help never link across portals.

export const SITES = [
  { key: 'docs', labelKey: 'site.docs', label: 'Docs', href: 'https://docs.oneofficeautomation.com/' },
  { key: 'downloads', labelKey: 'site.downloads', label: 'Downloads', href: 'https://downloads.oneofficeautomation.com/' },
  { key: 'support', labelKey: 'site.support', label: 'Support', href: 'https://support.oneofficeautomation.com/' },
  { key: 'store', labelKey: 'site.store', label: 'Store', href: 'https://store.oneofficeautomation.com/' },
  { key: 'partners', labelKey: 'site.partners', label: 'Partners', href: 'https://partners.oneofficeautomation.com/' },
  { key: 'licenses', labelKey: 'site.licenses', label: 'Licences', href: 'https://licenses.oneofficeautomation.com/' },
];

export const MAIN_SITE = { key: 'main', label: 'oneofficeautomation.com', href: 'https://oneofficeautomation.com/' };
