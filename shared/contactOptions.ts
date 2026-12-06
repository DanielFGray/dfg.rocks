/** The values the contact form's choices offer. The server decodes a submission against them. */
import { Schema as S } from "effect";

export const contactInstrumentValues = ["drums", "guitar", "piano", "other"] as const;
export const contactFormatValues = ["in-person", "online", "not-sure"] as const;
export const contactMethodValues = ["email", "call", "text"] as const;

export const ContactInstrument = S.Literals(contactInstrumentValues);
export const ContactFormat = S.Literals(contactFormatValues);

/** A way the visitor agrees to be contacted. */
export const ContactMethod = S.Literals(contactMethodValues);
export type ContactMethod = typeof ContactMethod.Type;
