/**
 * Typer för Stölden-motorn (Lager B). Ramverksoberoende, JSON-serialiserbart.
 *
 * Under `investigate` UNDERSÖKER man bara (scanna avtryck, läs logg, mikroskop)
 * — inget val, ingen poäng. Gissningen sker ENBART i slutet (`verdict`): ett
 * enda utpekande (välj → bekräfta). Ingen osäkerhetsmätare.
 */

export type ValvId = 'lag1' | 'lag2'
export type Role = 'A' | 'B'

/** Rollplatsen (XY-PLATSER): A = labb, B = fält med skannare, lyspenna och logggranskare. SOM.md "Mått per person för VALdi". */
export type Plats = 'labb' | 'skannare' | 'lyspenna' | 'logg'

export type Phase = 'intro' | 'investigate' | 'verdict' | 'solved' | 'failed'
export type Outcome = 'win' | 'lost'

export interface Person {
  band_id: string
  name?: string
  team: ValvId
  chosen_role: Role
  assigned_role: Role
  role_presented_as: 'manlig' | 'kvinnlig' | null
  /** Rollplatsen från entrén. Saknas = okänd (labb härleds ur sidan). */
  plats?: Plats
}

export interface GameState {
  phase: Phase
  /** Rundans id (sätts av ledaren vid start). Skiljer en ny runda från en gammal vid synk. */
  runda: number
  /** Spots som scannats (avtryck). */
  revealedSpotIds: string[]
  /** Personer man scannat fram (för verdikt-galleriet), i upptäcktsordning. */
  revealedPersonIds: string[]
  /** Antal avtryck per person (upprepad närvaro). */
  scanCounts: Record<string, number>
  /** FÄLT:s koppling person → rader i händelseloggen (index i LOG.entries; [] = "syns inte i loggen").
   *  Måste göras innan personen bedöms. Ingen rätt/fel-kontroll (Josef 2026-11-20). */
  links: Record<string, number[]>
  /** LABB: vilken misstänkt deras människohår matchar (en enda matchning), eller null. Synkas så att
   *  fältet ser den. Bilderna själva stannar i labb-fönstret. */
  hairMatch: string | null
  /** LABB: misstänkta vars hår labbet jämfört och sagt MATCHAR INTE om (Josef 2026-11-30). Saknas = []. */
  hairNej?: string[]
  /** Personer FÄLT markerat som misstänkta (topppanelen), i markeringsordning. */
  suspectIds: string[]
  /** Spot vars popup visas just nu (person ELLER smudge), eller null. */
  activeSpotId: string | null
  /** Den utpekade (sätts när sidorna enats och ÅNGRA-fönstret gått ut). Läses av poängen/avslutet. */
  verdictPick: string | null
  /** FÄLT:s bedömning per person på utredningsbordet: true = MISSTÄNKT, false = AVSKRIVEN.
   *  Saknas = inte bedömd än (personen står kvar i kön). */
  judged: Record<string, boolean>
  /** LABB:s framsteg — bara id/antal, bilderna lämnar aldrig labb-fönstret.
   *  prov = klara provglas (Q1–Q6), manniska = bilder i MÄNNISKA-burken, etiketter = av dem med färgetikett. */
  labb: { prov: string[]; manniska: number; etiketter: number }
  /** Utvägen "gå vidare ▸" (platsen inte klar men de vill/måste vidare). */
  vidare: { brott: boolean; mikroskop: boolean; ljusbord: boolean }
  /** Tavlan: varje sidas nål (personId eller null). Syns direkt hos båda (Josef 2026-11-26). */
  picks: Record<ValvId, string | null>
  /** Epoch-ms då nålarna blev överens (ÅNGRA-fönstret räknas härifrån). null = inte överens. */
  agreedAt: number | null
  /** Epoch-ms då skarpa rundan startade (VALdi-måttet `tid_s`). null före start. */
  startedAt: number | null
  /** Rätt svar (sätts vid start). */
  thiefId: string
  outcome: Outcome | null
  members: Record<ValvId, Person[]>
  version: number
}

export interface StateSignal {
  phase: Phase
  revealed: number
}
