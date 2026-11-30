/**
 * Pinia-store för Stölden — tunt orkestreringslager (ingen spellogik).
 * dispatch→reduce→effekter→broadcast, transport-synk mellan de två valven,
 * tutorial-koordinator (sync-barriär), timer och scan-söm.
 */

import { defineStore } from 'pinia'
import { ref, shallowRef, computed } from 'vue'

import { audio } from '@/station-kit/audio/AudioEngine'
import type { TransportMessage } from '@/station-kit/adapters/transport/Transport'
import type { ResultPayload } from '@/station-kit/adapters/result/ResultSink'
import { tagResult } from '@/station-kit/rotation/rotation'
import { useLjus } from '@/station-kit/ljus'
import { skickaResultat } from '@/station-kit/resultat'

import {
  config,
  SPOTS,
  personById,
  THIEF_ID,
  VALV,
  IDLE_RESTART,
  PROV_IDS,
  TAVLAN_VID_SEK,
  ANGRA_MS,
  type ValvId,
  type Spot,
  type Person as PersonInfo,
} from '@/config'

import { initialState, reduce, stateSignal, scanCountOf, type Action } from '../engine/gameEngine'
import type { GameState, Person } from '../engine/types'
import { personResults, roundScore } from '../engine/scoring'
import { createSeam, type Seam } from '../seam/createSeam'
import type { ScanEvent } from '../seam/Scan'
import { BADA, klassaScan, scanFeedback } from '../ljus'
import { faltPlats as faltPlatsAv, labbPlats as labbPlatsAv, faltAktuell as faltAktuellAv, tavlanRedo, overens } from '../engine/platser'

export type ViewSide = ValvId | 'shared'
export type OnbStage = 'tutorial' | 'live'

const IDLE_MS = IDLE_RESTART.minutes * 60_000

function viewFromHash(): ViewSide {
  const h = (typeof window !== 'undefined' ? window.location.hash : '').replace('#', '')
  return h === 'lag1' || h === 'lag2' || h === 'shared' ? (h as ViewSide) : 'shared'
}

function defaultRoster(): Record<ValvId, Person[]> {
  return {
    lag1: [{ band_id: 'syd-a', name: 'Alva', team: 'lag1', chosen_role: 'A', assigned_role: 'A', role_presented_as: null }],
    lag2: [{ band_id: 'nord-b', name: 'Noah', team: 'lag2', chosen_role: 'B', assigned_role: 'B', role_presented_as: null }],
  }
}

export const useUndersokningenStore = defineStore('undersokningen', () => {
  const state = ref<GameState>(initialState(defaultRoster()))
  /** Stationsljuset (station-kit/ljus) — no-op tills appen kört initLjus. */
  const ljus = useLjus()
  const seam = shallowRef<Seam | null>(null)

  const view = ref<ViewSide>(viewFromHash())
  const leader = computed(() => view.value === 'shared' || view.value === 'lag1')

  const onbStage = ref<OnbStage>('tutorial')
  const onbReady = ref<Record<ValvId, boolean>>({ lag1: false, lag2: false })
  /** VALdi-introts delade klocka: epoch-ms där introts tid 0 ligger (null = ej startat). Ledaren
   *  startar; ett tryck (hoppa kapitel) flyttar den. Båda skärmarna räknar t = (nu − introStartAt). */
  const introStartAt = ref<number | null>(null)
  /** Vilka skärmar som kommit fram till VALdi-introt. Ledaren startar klockan först när båda är där. */
  const introRedo = ref<Record<ValvId, boolean>>({ lag1: false, lag2: false })

  const paused = ref(false)
  const sessionActive = ref(false)
  const now = ref(Date.now())
  const lastActivityAt = ref(Date.now())
  const resetSignal = ref(0)
  const mqttOn = ref(false)
  const timerEndsAt = ref<number | null>(null)

  let resultSent = false
  /** Ledaren öppnar tavlan av sig själv EN gång per orsak (båda klara / 1:30 kvar) — går de tillbaka
   *  till borden öppnas den inte igen förrän de själva trycker TILL TAVLAN. */
  let autoTavlan = { redo: false, tid: false }
  let timer: ReturnType<typeof setInterval> | null = null

  /* ---------------- kärna ---------------- */

  function dispatch(action: Action): void {
    const next = reduce(state.value, action)
    if (next === state.value) return
    state.value = next
    applyEffects()
    broadcast()
  }

  function applyEffects(): void {
    const s = state.value
    // Skanningens ljud + ljus sker i scanSpot (fältfönstret, där skanningen händer).
    // Utfallets ljus + ljud sätts i avslutets avslöjande-takt (VerdictScreen, bara ledaren),
    // inte här — så att uppbyggnaden och spänningen hinner före (XY-RESULTAT-OCH-VINST §2.3).

    seam.value?.state.set(stateSignal(s))
    // Resultatet låses när utfallet kommer: bara ledaren skickar, en gång (station-kit/resultat).
    if ((s.phase === 'solved' || s.phase === 'failed') && !resultSent) {
      resultSent = true
      skickaResultat(tagResult(buildResultPayload()), { ledare: leader.value, reserv: seam.value?.result })
    }
    if (s.phase !== 'solved' && s.phase !== 'failed') resultSent = false

  }

  function plainState(): GameState {
    return JSON.parse(JSON.stringify(state.value)) as GameState
  }
  /** Snapshot till andra skärmen. `ledare` = facit vid krock (se gameEngine `sync`). */
  function broadcast(): void {
    seam.value?.transport.send({ kind: 'snapshot', payload: { state: plainState(), ledare: leader.value } })
  }

  function onMessage(msg: TransportMessage): void {
    switch (msg.kind) {
      case 'snapshot': {
        const p = msg.payload as { state: GameState; ledare: boolean }
        if (!p?.state) break
        const next = reduce(state.value, { type: 'sync', state: p.state, fromLeader: p.ledare })
        if (next !== state.value) {
          state.value = next
          applyEffects() // spegling: uppdatera state (ljud/ljus väljer själva fönster)
        } else if (leader.value && !p.ledare && JSON.stringify(p.state) !== JSON.stringify(state.value)) {
          // Följaren har ett annat tillstånd än ledaren (krock eller missad nollställning):
          // skicka ledarens så att följaren rättar sig, i stället för att skärmarna glider isär.
          broadcast()
        }
        break
      }
      case 'hello': {
        broadcast()
        seam.value?.transport.send({ kind: 'onbStage', payload: { stage: onbStage.value } })
        if (timerEndsAt.value) seam.value?.transport.send({ kind: 'timer', payload: timerEndsAt.value })
        if (introStartAt.value) seam.value?.transport.send({ kind: 'introStartAt', payload: { at: introStartAt.value } })
        break
      }
      case 'onbStage': {
        const p = msg.payload as { stage: OnbStage }
        if (p.stage !== onbStage.value) {
          onbStage.value = p.stage
          onbReady.value = { lag1: false, lag2: false }
        }
        break
      }
      case 'onbReady': {
        const p = msg.payload as { vault: ValvId }
        onbReady.value = { ...onbReady.value, [p.vault]: true }
        break
      }
      case 'timer':
        timerEndsAt.value = msg.payload as number
        break
      case 'introStartAt':
        introStartAt.value = (msg.payload as { at: number }).at
        break
      case 'introRedo': {
        const v = (msg.payload as { vault: ValvId }).vault
        if (v === 'lag1' || v === 'lag2') introRedo.value = { ...introRedo.value, [v]: true }
        break
      }
      case 'pause':
        paused.value = (msg.payload as { paused: boolean }).paused
        break
      case 'sessionReset':
        doReset(false)
        break
      case 'activity':
        notifyActivity(false)
        break
      case 'quit':
        closeWindow()
        break
    }
  }

  /* ---------------- tutorial ---------------- */

  function onbGoto(stage: OnbStage): void {
    if (stage === onbStage.value) return
    onbStage.value = stage
    onbReady.value = { lag1: false, lag2: false }
    seam.value?.transport.send({ kind: 'onbStage', payload: { stage } })
  }
  /** Sätt introts klocka (start eller hopp) och synka den till andra skärmen. */
  function introStart(at: number): void {
    introStartAt.value = at
    seam.value?.transport.send({ kind: 'introStartAt', payload: { at } })
  }
  /** Den här skärmen är framme vid VALdi-introt (skickas om tills klockan startat — tål missade meddelanden). */
  function introMarkRedo(vault: ValvId): void {
    introRedo.value = { ...introRedo.value, [vault]: true }
    seam.value?.transport.send({ kind: 'introRedo', payload: { vault } })
  }
  function onbMarkReady(vault: ValvId): void {
    if (onbReady.value[vault]) return
    onbReady.value = { ...onbReady.value, [vault]: true }
    seam.value?.transport.send({ kind: 'onbReady', payload: { vault } })
  }

  /* ---------------- scan-söm ---------------- */

  function scanSpot(spotId: string): void {
    const spot = SPOTS.find((s) => s.id === spotId)
    if (!spot) return
    const u = klassaScan(state.value, spot)
    if (u) scanFeedback(ljus, u)
    dispatch({ type: 'scanSpot', spotId: spot.id, person: spot.person })
    notifyActivity()
  }
  function handleScanEvent(ev: ScanEvent): void {
    if (ev.kind === 'scan') {
      // RFID-sensor: UID → spot (Spot.tag). Fallback: taggen = spot-id (mock/test).
      const spot = SPOTS.find((s) => s.tag && s.tag === ev.tag) ?? SPOTS.find((s) => s.id === ev.tag)
      if (spot) scanSpot(spot.id)
      else {
        // Okänd UID: ignorerades tyst förut → visa att läsaren lever men taggen är okänd.
        const u = klassaScan(state.value, undefined)
        if (u) scanFeedback(ljus, u)
      }
    } else if (ev.kind === 'home') dispatch({ type: 'closePopup' })
  }
  function closePopup(): void {
    dispatch({ type: 'closePopup' })
    notifyActivity()
  }
  /** FÄLT stämplar personen på utredningsbordet: MISSTÄNKT (→ rörposten till labbet) eller AVSKRIVEN. */
  function markSuspect(personId: string, suspect: boolean): void {
    dispatch({ type: 'markSuspect', personId, suspect })
    audio.play('stamp') // stämpeln (stationsljudet behålls → gesten tyst)
    if (suspect) ljus.gest('kvitto', BADA, { tyst: true })
    notifyActivity()
  }
  /** LABB:s framsteg (antal/id) → fältet ser det, platserna härleds ur det. */
  function labbProgress(prov: string[], manniska: number, etiketter: number): void {
    dispatch({ type: 'labbProgress', prov, manniska, etiketter })
  }
  /** Utvägen: gå vidare från en plats som inte är klar. */
  function gaVidare(plats: 'brott' | 'mikroskop' | 'ljusbord'): void {
    dispatch({ type: 'gaVidare', plats })
    notifyActivity()
  }
  /** Tavlan: sätt (eller ta bort) den här sidans nål. Syns direkt hos båda. */
  function pickThief(vault: ValvId, personId: string | null): void {
    dispatch({ type: 'pickThief', vault, personId, at: Date.now() })
    notifyActivity()
  }

  /** FÄLT kopplar en person till rader i händelseloggen ([] = syns inte i loggen). */
  function linkLog(personId: string, entries: number[]): void {
    dispatch({ type: 'linkLog', personId, entries })
    notifyActivity()
  }
  /** LABB matchar sitt människohår mot en misstänkt (null = ta bort matchningen). */
  function matchHair(personId: string | null): void {
    dispatch({ type: 'matchHair', personId })
    notifyActivity()
  }
  const hairMatch = computed(() => state.value.hairMatch ?? null)
  /** LABB: håret matchar INTE den misstänkta (nej = false ångrar). */
  function hairNej(personId: string, nej = true): void {
    dispatch({ type: 'hairNej', personId, nej })
    notifyActivity()
  }
  const hairNejIds = computed(() => state.value.hairNej ?? [])
  /** Loggraderna FÄLT kopplat till personen, eller null om de inte kopplat än. */
  function linksFor(personId: string): number[] | null {
    return state.value.links?.[personId] ?? null
  }

  /* ---------------- verdikt / omgång ---------------- */

  function startLive(): void {
    autoTavlan = { redo: false, tid: false }
    const at = Date.now()
    dispatch({ type: 'start', thiefId: THIEF_ID, runda: at, at })
    const ends = at + config.timerSeconds * 1000
    timerEndsAt.value = ends
    seam.value?.transport.send({ kind: 'timer', payload: ends })
    // Inget eget 'live'-ljud här: ModeCountdown spelar redan svepet (spelades två gånger).
  }
  function openVerdict(): void {
    dispatch({ type: 'openVerdict' })
    notifyActivity()
  }
  /** Tillbaka till utredningen från verdiktet (bara medan tiden räcker — UI:t avgör). */
  function closeVerdict(): void {
    dispatch({ type: 'closeVerdict' })
    notifyActivity()
  }
  function selectThief(personId: string): void {
    dispatch({ type: 'selectThief', personId })
    notifyActivity()
  }
  function confirmThief(): void {
    dispatch({ type: 'confirmThief' })
    notifyActivity()
  }
  /** Hörngesten (station-kit/kiosk/kioskSkip) i spelet, bara för facilitatorn: utredningen → verdiktet;
   *  verdiktet → avgör (markerad pekas ut, annars utan utpekande — samma som när fristen gått ut). */
  function hoppaFram(): void {
    if (state.value.phase === 'investigate') dispatch({ type: 'openVerdict' })
    else if (state.value.phase === 'verdict') dispatch({ type: 'timeoutVerdict' })
    notifyActivity()
  }

  /* ---------------- resultat ---------------- */

  function buildResultPayload(): ResultPayload {
    const pr = personResults(state.value, Date.now()) // byggs när utfallet kommer → slutet för tid_s
    const sum = (team: ValvId) => pr[team].reduce((a, p) => a + p.result_value, 0)
    return { grupp: 'pilot', rollresultat_A: sum('lag1'), rollresultat_B: sum('lag2'), personer: [...pr.lag1, ...pr.lag2] }
  }

  /* ---------------- paus / idle / reset ---------------- */

  function setPaused(p: boolean): void {
    paused.value = p
    seam.value?.transport.send({ kind: 'pause', payload: { paused: p } })
  }
  function togglePause(): void {
    setPaused(!paused.value)
  }
  function notifyActivity(broadcastIt = true): void {
    lastActivityAt.value = Date.now()
    if (broadcastIt) seam.value?.transport.send({ kind: 'activity', payload: null })
  }
  function setSessionActive(v: boolean): void {
    sessionActive.value = v
    if (v) lastActivityAt.value = Date.now()
  }
  function doReset(broadcastIt = true): void {
    autoTavlan = { redo: false, tid: false }
    dispatch({ type: 'reset', members: defaultRoster() })
    onbStage.value = 'tutorial'
    onbReady.value = { lag1: false, lag2: false }
    introStartAt.value = null
    introRedo.value = { lag1: false, lag2: false }
    paused.value = false
    resultSent = false
    timerEndsAt.value = null
    seam.value?.state.reset()
    resetSignal.value += 1
    if (broadcastIt) seam.value?.transport.send({ kind: 'sessionReset', payload: null })
  }
  function reset(): void {
    doReset(true)
  }

  /** Stäng fönstren → tillbaka till skrivbordet (avsluta-knappen). */
  function closeWindow(): void {
    try {
      window.close()
    } catch {
      /* kan vara blockerat beroende på hur fönstret öppnats — deploy stänger då */
    }
  }
  function quitStation(): void {
    seam.value?.transport.send({ kind: 'quit', payload: null })
    closeWindow()
  }

  /* ---------------- härledda värden ---------------- */

  const phase = computed(() => state.value.phase)
  const outcome = computed(() => state.value.outcome)
  const verdictPick = computed(() => state.value.verdictPick)

  const activeSpot = computed<Spot | null>(() =>
    state.value.activeSpotId ? (SPOTS.find((s) => s.id === state.value.activeSpotId) ?? null) : null,
  )
  const activePerson = computed<PersonInfo | null>(() => {
    const sp = activeSpot.value
    if (!sp || sp.person === 'smudge') return null
    return personById(sp.person) ?? null
  })
  const activeIsSmudge = computed(() => activeSpot.value?.person === 'smudge')

  const spotStatuses = computed(() =>
    SPOTS.map((s) => ({ ...s, scanned: state.value.revealedSpotIds.includes(s.id) })),
  )
  /** Personer man scannat fram (verdikt-galleriet), med avtrycks-räknare. */
  const revealedPersons = computed(() =>
    state.value.revealedPersonIds
      .map((id) => personById(id))
      .filter((p): p is PersonInfo => !!p)
      .map((p) => ({ ...p, count: scanCountOf(state.value, p.id) })),
  )
  /** Misstänkta FÄLT markerat (topppanelen), i markeringsordning. */
  const suspects = computed(() =>
    state.value.suspectIds
      .map((id) => personById(id))
      .filter((p): p is PersonInfo => !!p),
  )
  function isSuspect(personId: string): boolean {
    return state.value.suspectIds.includes(personId)
  }
  const score = computed(() => roundScore(state.value))

  /* ---- stegflödet (engine/platser) ---- */
  const faltPlats = computed(() => faltPlatsAv(state.value, SPOTS.length))
  const labbPlats = computed(() => labbPlatsAv(state.value, PROV_IDS.length))
  /** Personen på utredningsbordet just nu (första obedömda), eller null. */
  const faltAktuell = computed(() => {
    const id = faltAktuellAv(state.value)
    return id ? (personById(id) ?? null) : null
  })
  const picks = computed(() => state.value.picks ?? { lag1: null, lag2: null })
  const overensOm = computed(() => overens(state.value))
  /** Kvar av ÅNGRA-fönstret i hela sekunder (0 = inget fönster). */
  const angraKvar = computed(() =>
    state.value.agreedAt ? Math.max(0, Math.ceil((state.value.agreedAt + ANGRA_MS - now.value) / 1000)) : 0,
  )

  const secondsLeft = computed(() => {
    if (!timerEndsAt.value) return config.timerSeconds
    return Math.max(0, Math.ceil((timerEndsAt.value - now.value) / 1000))
  })
  const timerWarn = computed(() => secondsLeft.value > 0 && secondsLeft.value <= config.timerWarnAt)

  function valvRole(v: ViewSide) {
    return v === 'shared' ? null : VALV[v]
  }
  function setView(v: ViewSide): void {
    view.value = v
    if (typeof window !== 'undefined') window.location.hash = v
  }

  /* ---------------- livscykel ---------------- */

  function init(): void {
    if (!seam.value) seam.value = createSeam()
    mqttOn.value = !!seam.value.mqtt
    seam.value.transport.subscribe(onMessage)
    // Bara FÄLT-fönstret prenumererar på scan-söm (annars dubbelhantering).
    if (view.value === 'lag2' || view.value === 'shared') seam.value.scan.subscribe(handleScanEvent)
    seam.value.transport.send({ kind: 'hello', payload: null })
    let hjartslag = 0
    timer = setInterval(() => {
      now.value = Date.now()
      // Hjärtslag: ledaren skickar sitt tillstånd varannan sekund, så en följare som missat
      // ett meddelande (reläet, omladdning) hittar tillbaka utan att någon behöver nollställa.
      if (leader.value && ++hjartslag % 4 === 0) broadcast()
      // Timer slut → tvinga fram verdikt (bara leader driver).
      if (leader.value && state.value.phase === 'investigate' && timerEndsAt.value && now.value >= timerEndsAt.value) {
        dispatch({ type: 'openVerdict' })
        ljus.gest('stanger', BADA) // tiden ute → utredningen stängs
      }
      // Stegflödet: tavlan öppnas av sig själv när båda sidor är klara, eller när 1:30 återstår (en gång var).
      if (leader.value && state.value.phase === 'investigate' && timerEndsAt.value) {
        if (!autoTavlan.redo && tavlanRedo(state.value, SPOTS.length)) {
          autoTavlan.redo = true
          dispatch({ type: 'openVerdict' })
        } else if (!autoTavlan.tid && timerEndsAt.value - now.value <= TAVLAN_VID_SEK * 1000) {
          autoTavlan.tid = true
          dispatch({ type: 'openVerdict' })
        }
      }
      // Tavlan: nålarna överens och ÅNGRA-fönstret ute → utpekat. Tiden ute avgör INTE längre av sig själv
      // (Josef 2026-11-26: de måste enas) — idle-återställningen och hörngesten hindrar att stationen låser sig.
      if (
        leader.value &&
        state.value.phase === 'verdict' &&
        state.value.agreedAt &&
        overens(state.value) &&
        now.value >= state.value.agreedAt + ANGRA_MS
      ) {
        dispatch({ type: 'confirmThief' })
      }
      if (leader.value && sessionActive.value && IDLE_MS > 0 && now.value - lastActivityAt.value >= IDLE_MS) {
        doReset(true)
      }
    }, 500)
  }
  function dispose(): void {
    if (timer) clearInterval(timer)
    timer = null
    seam.value?.transport.close()
    seam.value?.scan.close()
    seam.value?.mqtt?.end()
    // Släpp den stängda sömmen så en ny init() skapar en färsk (bl.a. vid HMR).
    seam.value = null
  }

  /** Entrén (station-kit/entre) har lottat rollerna → gruppen i spelet (bara ledaren, synkas via snapshot). */
  function setRoster(members: Record<ValvId, Person[]>): void {
    if (leader.value) dispatch({ type: 'setMembers', members })
  }
  /** Skärm↔skärm-transporten (entrén delar röster/lottning över den). */
  function transport() {
    return seam.value?.transport ?? null
  }

  return {
    state,
    setRoster,
    transport,
    view,
    leader,
    onbStage,
    onbReady,
    introStartAt,
    introRedo,
    paused,
    sessionActive,
    now,
    resetSignal,
    mqttOn,
    timerEndsAt,
    secondsLeft,
    timerWarn,
    phase,
    outcome,
    verdictPick,
    activeSpot,
    activePerson,
    activeIsSmudge,
    spotStatuses,
    revealedPersons,
    suspects,
    isSuspect,
    score,
    valvRole,
    setView,
    onbGoto,
    onbMarkReady,
    introStart,
    introMarkRedo,
    scanSpot,
    closePopup,
    markSuspect,
    linkLog,
    linksFor,
    matchHair,
    hairMatch,
    hairNej,
    hairNejIds,
    startLive,
    openVerdict,
    closeVerdict,
    selectThief,
    confirmThief,
    hoppaFram,
    labbProgress,
    gaVidare,
    pickThief,
    faltPlats,
    labbPlats,
    faltAktuell,
    picks,
    overensOm,
    angraKvar,
    reset,
    quitStation,
    setPaused,
    togglePause,
    notifyActivity,
    setSessionActive,
    buildResultPayload,
    init,
    dispose,
  }
})
