// The business's real public details, in one place (pre-production audit
// #57/#58). The site used invented ones ("+94 81 249 0000", "No. 24, Spice
// Garden Road"). Leave a field empty to hide it everywhere: never put a
// placeholder here. Fill these in before launch (see the deployment checklist).
export const BUSINESS = {
  // Registered business name and address, shown on the legal pages.
  legalName: "",
  address: [] as string[],
  // Customer phone, as displayed, e.g. "+94 81 234 5678".
  phone: "",
  // WhatsApp number in international form, digits only, e.g. "94812345678".
  whatsapp: "",
  // Support hours, e.g. "Mon–Sat · 9:00–18:00 IST".
  hours: "",
  // The one mailbox confirmed to receive mail.
  email: "support@aranyaceylon.com",
  // Social profiles: [name, handle, url]. Empty hides the block.
  socials: [] as [string, string, string][],
};

export const telHref = (phone: string) => "tel:" + phone.replace(/[^\d+]/g, "");
export const whatsappHref = (digits: string) => "https://wa.me/" + digits.replace(/\D/g, "");
export const mailHref = (address: string) => "mailto:" + address;
