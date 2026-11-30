<script setup lang="ts">
/**
 * App-skal för Stölden. Attract → tutorial → skarpt fall. Två fönster på en NUC
 * (#lag1 = LABB, #lag2 = FÄLT), synk via BroadcastChannel. data-mode: blått under
 * tutorial, orange skarpt. Timer syns under fallet; verdikt pekas ut på fält-skärmen.
 */
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { config, ROLLVAL, ROLLVAL_OVERLAY_SETS, ROLLVAL_PORTRATT_SETS, ENTRE, BANDLOST, SIDE_TO_VALV, MISSIONS, ROLE_ATTRACT, MUSIC, ROTATION, LJUS, asset, type RoleId } from '@/config'
import { useStationMode } from '@/station-kit/mode/useStationMode'
import { audio } from '@/station-kit/audio/AudioEngine'
import CrtScreen from '@/station-kit/components/CrtScreen.vue'
import AttractScreen from '@/station-kit/components/AttractScreen.vue'
import Entre from '@/station-kit/entre/Entre.vue'
import { initEntre } from '@/station-kit/entre/entre'
import ModeCountdown from '@/station-kit/components/ModeCountdown.vue'
import SpellageSymbol from '@/station-kit/spellage/SpellageSymbol.vue'
import MuteButton from '@/station-kit/components/MuteButton.vue'
import { useI18n } from '@/station-kit/i18n'
import { useUndersokningenStore } from './store/undersokningenStore'
import { platsFran } from './engine/scoring'
import LabbConsole from './components/LabbConsole.vue'
import FaltConsole from './components/FaltConsole.vue'
import VerdictScreen from './components/VerdictScreen.vue'
import Tavlan from './components/platser/Tavlan.vue'
import PilotPanel from './components/PilotPanel.vue'
import FacilitatorControls from './components/FacilitatorControls.vue'
import Onboarding from './onboarding/Onboarding.vue'
import RotationScreens from '@/station-kit/rotation/RotationScreens.vue'
import { initRotation, rotationOptions } from '@/station-kit/rotation/rotation'
import { initResultat, resultatOptions } from '@/station-kit/resultat'
import LekStandalone from '@/station-kit/lek/LekStandalone.vue'
import { lekPreviewFromUrl } from '@/station-kit/lek/lekSync'
import VadArDetLek from './lek/VadArDetLek.vue'
import { initLjus, ljusOptions, lageFranRotation, medSaHarBlevDet, LjusRemsa, type Lage } from '@/station-kit/ljus'
import { initFilm, filmOptions, FilmOverlay } from '@/station-kit/film'
import { initIncheckning, incheckningOptions } from '@/station-kit/incheckning/incheckning'
import IncheckningScreen from '@/station-kit/incheckning/IncheckningScreen.vue'
import { spela, appLage, varningsNiva, BADA } from './ljus'
import { useHoppa, pilotUi } from '@/station-kit/kiosk/kioskSkip'

const store = useUndersokningenStore()
const { t } = useI18n()
const { setMode } = useStationMode()

// Pilotpanelen (⚙) och facilitatorns Paus/Nollställ/Avsluta syns bara med ?pilot=1 (Josef 2026-11-26:
// inga sådana knappar på skärmen). Hörngesten (håll övre högra hörnet 2 s) tar nästa steg i stället.
const visaPilot = pilotUi()
const isPilot = config.mode === 'pilot' && visaPilot
const entered = ref(false)
const showGoLive = ref(false)

// --- Rotationen + entrén (station-kit): entréns attract visar "Testgrupp X — tryck"
//     + sidindelningen, sedan rollval-klipp → valet → ombalansering → "gå till sida A/B".
//     Sida A = lag1 = LABB, sida B = lag2 = FÄLT (config ENTRE). ---
const rotation = initRotation(rotationOptions(ROTATION))
// Resultatet ut (station-kit/resultat): på när rotationen är på, överstyrs med ?result=1|0 / VITE_RESULT.
{
  const rot = rotationOptions(ROTATION)
  initResultat(resultatOptions({ stationN: ROTATION.stationN, enabled: rot.enabled, mqttUrl: rot.mqttUrl }))
}
const entre = initEntre({
  stationN: ROTATION.stationN,
  config: ENTRE,
  mqttUrl: rotationOptions(ROTATION).mqttUrl,
  bandlost: BANDLOST,
})
const entreDone = computed(() => entre.state.step === 'klar')

// --- Stationsljuset (station-kit/ljus, XY-FEEDBACK-LJUS-LJUD §5.3): samma broker som rotationen.
//     Ledarfönstret (labb/delad) är ENDA skrivaren av basen; fältfönstret skickar bara gester
//     för det som sker hos det (skanningar, misstänkta). ?ljus=visa = förhandsremsa. ---
const ljus = initLjus(
  ljusOptions({
    stationN: ROTATION.stationN,
    enabled: config.mode === 'production',
    mqttUrl: rotationOptions(ROTATION).mqttUrl,
    valv: LJUS.valv,
    segment: LJUS.segment,
    skrivare: store.leader,
    spela,
  }),
)
// --- Regis filmer (station-kit/film, SOM.md "Filmer i riggen"): trailern helskärm i båda
//     fönstren medan regi står i trailerfasen, sedan tillbaka till stationen. ---
//     I reveal/sortering/syv visar overlayen broker-NUC:ens appar (SOM.md "Appar i riggen").
initFilm(
  filmOptions({
    enabled: config.mode === 'production',
    mqttUrl: rotationOptions(ROTATION).mqttUrl,
    stationN: ROTATION.stationN,
    sida: store.view === 'lag1' ? 'A' : store.view === 'lag2' ? 'B' : null,
  }),
)
// --- Incheckningen (station-kit/incheckning, SOM.md "Incheckningen vid stationerna"): medan regi står i
//     incheckningen visar stationen gruppen som börjar här ("Ta ditt band") → "Alla har sina band på sig"
//     → station<N>/incheckad. Regi går till trailern när alla stationer kvitterat. ---
initIncheckning(
  incheckningOptions({
    stationN: ROTATION.stationN,
    enabled: config.mode === 'production',
    mqttUrl: rotationOptions(ROTATION).mqttUrl,
    bandlost: BANDLOST,
  }),
)
watch(
  () => [store.view, store.leader] as const,
  ([v, leader]) => entre.setScreen({ side: v === 'lag1' ? 'A' : v === 'lag2' ? 'B' : null, leader }),
  { immediate: true },
)
/** Entrén klar → lottade roller in i spelet (ledaren dispatchar; synkas). */
function onEntreDone(): void {
  const team = (side: 'A' | 'B') =>
    entre.personer.value
      .filter((p) => p.side === side)
      .map((p) => ({
        band_id: p.band_id,
        name: p.name,
        team: SIDE_TO_VALV[side],
        // DB: chosen_role är NOT NULL — den som inte hann välja (facilitatorns "Lotta nu") loggas som sin tilldelade roll.
        chosen_role: p.chosen_role ?? p.assigned_role,
        assigned_role: p.assigned_role,
        // Klippsetet ur DB (station<N>/group set_id + female_role) → hur den valda rollen presenterades.
        role_presented_as: entre.presentedAs(p),
        // Rollplatsen (labb/skannare/lyspenna/logg) → VALdi-måtten i station3/result.
        plats: platsFran(p.plats),
      }))
  store.setRoster({ lag1: team('A'), lag2: team('B') })
}

/** Attract per roll: varje skärm (lag1=LABB, lag2=FÄLT) visar sin egen bild + uppdrag. */
const attractRole = computed<RoleId | null>(() =>
  store.view === 'lag1' ? 'labb' : store.view === 'lag2' ? 'falt' : null,
)
const attractImage = computed(() => (attractRole.value ? asset(ROLE_ATTRACT[attractRole.value].image) : undefined))
const attractRoleName = computed(() => (attractRole.value ? ROLE_ATTRACT[attractRole.value].role : undefined))
const attractMission = computed(() => (attractRole.value ? MISSIONS[attractRole.value].short : undefined))

const onboarded = computed(() => store.onbStage === 'live')
// --- Lek-läget (lila, efter done): "Vad är det?" — labb skannar, alla gissar; fält-skärmen
//     visar instruktionen + bilden. XY-VANTUPPGIFTER.md 3C (modifierad). ?lek=1 = förhandsvisning. ---
const lekPreview = lekPreviewFromUrl()
const lekRole = computed(() => (store.view === 'lag1' ? 'labb' : store.view === 'lag2' ? 'falt' : 'shared'))

const isShared = computed(() => store.view === 'shared')
const onboardTeam = computed(() => (store.view === 'lag2' ? 'lag2' : 'lag1'))
/** Stegflödet: investigate → platserna (konsolerna), verdict → ★ tavlan på båda skärmarna, utfall → avslutet. */
const tavlan = computed(() => store.phase === 'verdict')
const utfall = computed(() => store.phase === 'solved' || store.phase === 'failed')

const stationMode = computed<'tutorial' | 'live'>(() =>
  entered.value && !onboarded.value && entreDone.value ? 'tutorial' : 'live',
)
watch(
  stationMode,
  (m) => {
    setMode(m)
  },
  { immediate: true },
)

// --- Bakgrundsmusik (Josef 2026-11-26): tyst under entrén, rollintrot, spellägeskortet och
//     intro-rösten; börjar från början när TUTORIALEN (rollgenomgången) börjar, svag där och
//     högre skarpt. EN källa: bara ledar-fönstret spelar, annars dubbelspelas den osynkat. ---
const tutorialStartad = ref(false)
// Utfallet bryter musiken (Josef 2026-11-26): när tjuven är utpekad tystnar den tvärt, så avslutets
// virvel + slag + final-stinger står ensamma. Startar om från början nästa runda.
const musikNiva = computed(() =>
  !entered.value || !(tutorialStartad.value || onboarded.value) || store.phase === 'solved' || store.phase === 'failed'
    ? 0
    : onboarded.value ? MUSIC.live : MUSIC.tutorial,
)
watch(musikNiva, (n, old) => {
  if (!store.leader) return
  if (n > 0 && !(old > 0)) audio.startMusic(asset(MUSIC.track), n)
  else if (n > 0) audio.setMusicLevel(n)
  else audio.stopMusic()
})

const showTimer = computed(() => onboarded.value && (store.phase === 'investigate' || store.phase === 'verdict'))

// --- Ljusets läge: rotationen styr när den är på (ankomst/tutorial/skarp/lek); annars appens
//     egna faser (attract = vila, tutorial, skarpt). Utfallet (vinst/förlust) håller sin bas
//     tills läget byts. Övergång till lek → 'klar'-gesten (bara skrivaren, en gång). ---
const ljusLage = computed<Lage | null>(() =>
  medSaHarBlevDet(
    entre.state.step,
    rotation.state.phase !== 'off'
      ? lageFranRotation(rotation.state.phase, rotation.state.mode)
      : appLage({ entered: entered.value, entreDone: entreDone.value, onboarded: onboarded.value }),
  ),
)
watch(
  ljusLage,
  (l, old) => {
    if (l === 'lek' && old !== 'lek' && store.leader) ljus.gest('klar', BADA)
    else ljus.lage(l, BADA)
  },
  { immediate: true },
)
// Tidsvarning (synkad timer → bara skrivaren): ≤15 s andning + tick, ≤5 s blink + sista-tick.
const varning = computed(() => varningsNiva(store.secondsLeft, showTimer.value && !!store.timerEndsAt))
watch(varning, (n, old) => {
  if (!store.leader) return
  ljus.varning(n, BADA)
  if (n > (old ?? 0)) ljus.ljud(n === 2 ? 'sista' : 'varning')
})

function enter(): void {
  entered.value = true
}
watch(entered, (v) => {
  store.setSessionActive(v)
  if (!v) tutorialStartad.value = false // ny grupp → musiken väntar på nästa tutorial
})

watch(onboarded, (v) => {
  if (v && store.phase !== 'investigate') showGoLive.value = true
  if (v) rotation.markSkarp()
})

// --- Rotationen: entréns touch = begin(); verdikt-skärmens "klara"-knapp = done + lek
//     (VerdictScreen); lämnar gruppen 'running' (lek / ny grupp) → stationen återställs. ---
watch(
  () => rotation.state.phase,
  (p, old) => {
    if (p === 'running') {
      audio.unlock()
      enter()
    } else if (old === 'running') store.reset()
  },
)
// Hörngesten i det skarpa spelet: utredningen → verdiktet → avgör (avslutet har eget hopp).
useHoppa(() => {
  if (!onboarded.value || (store.phase !== 'investigate' && store.phase !== 'verdict')) return false
  store.hoppaFram()
  return true
})
// Entrén lämnade väntskärmen i DEN HÄR skärmen utan att den egna rotationen startats (andra sidan
// eller hörngesten drev entrén vidare) → starta den här också, så att båda skärmarna går till lek
// tillsammans när gruppen är klar (annars visade den ena "nästa körning", Josef 2026-11-26).
watch(
  () => entre.state.step,
  (st) => {
    if (st !== 'attract' && rotation.state.phase === 'group') rotation.begin()
  },
)
function goLiveDone(): void {
  showGoLive.value = false
  if (store.leader && store.phase !== 'investigate') store.startLive()
}

watch(
  () => store.resetSignal,
  () => {
    entered.value = false
    showGoLive.value = false
    entre.reset()
  },
)

const ACTIVITY = ['pointerdown', 'keydown', 'touchstart'] as const
function onActivity(): void {
  store.notifyActivity()
}
function onContextMenu(e: Event): void {
  e.preventDefault()
}
onMounted(() => {
  store.init()
  entre.attachTransport(store.transport())
  rotation.attachTransport(store.transport()) // operatörspanelens "börja om" når stationens andra skärm
  window.addEventListener('contextmenu', onContextMenu)
  for (const ev of ACTIVITY) window.addEventListener(ev, onActivity, { passive: true })
})
onUnmounted(() => {
  window.removeEventListener('contextmenu', onContextMenu)
  for (const ev of ACTIVITY) window.removeEventListener(ev, onActivity)
  store.dispose()
})
</script>

<template>
  <div class="app" :data-mode="stationMode">
    <!-- Entrén: attract (testgrupp + sidindelning) → rollval → valet → utfall -->
    <CrtScreen v-if="!entreDone">
      <Entre :rollval="ROLLVAL" :overlay-sets="ROLLVAL_OVERLAY_SETS" :portratt-sets="ROLLVAL_PORTRATT_SETS" @start="enter" @done="onEntreDone">
        <template #attract="{ start }">
          <AttractScreen
            :mission="attractMission"
            :image="attractImage"
            :role="attractRoleName"
            @start="start"
          />
        </template>
      </Entre>
    </CrtScreen>

    <!-- Tutorial -->
    <CrtScreen v-else-if="!onboarded">
      <Onboarding :team="onboardTeam" :shared="isShared" @tutorial="tutorialStartad = true" />
    </CrtScreen>

    <!-- Skarpt -->
    <div v-else class="app__live">
      <!-- Timern bor i platsremsan / tavlans band (stegflödet) — ingen egen rad överst. -->
      <div v-if="isShared" class="app__split">
        <CrtScreen>
          <Tavlan v-if="tavlan || utfall" vault="lag1" />
          <LabbConsole v-else />
        </CrtScreen>
        <CrtScreen>
          <VerdictScreen v-if="utfall" />
          <Tavlan v-else-if="tavlan" vault="lag2" />
          <FaltConsole v-else />
        </CrtScreen>
      </div>
      <CrtScreen v-else-if="store.view === 'lag1'">
        <VerdictScreen v-if="utfall" />
        <Tavlan v-else-if="tavlan" vault="lag1" />
        <LabbConsole v-else />
      </CrtScreen>
      <CrtScreen v-else>
        <VerdictScreen v-if="utfall" />
        <Tavlan v-else-if="tavlan" vault="lag2" />
        <FaltConsole v-else />
      </CrtScreen>
    </div>

    <!-- Overlays -->
    <MuteButton v-if="visaPilot" class="app__mute" />
    <FacilitatorControls v-if="entered && visaPilot" />
    <PilotPanel v-if="isPilot && entered" />
    <!-- Spelläget ④: symbolen + TILLSAMMANS i nedräkningen (xy-produktion/spellage §9) -->
    <ModeCountdown v-if="showGoLive" :title="t('mode.golive_title')" :under="t('mode.golive_under')" :from="3" @done="goLiveDone">
      <template #symbol><SpellageSymbol lage="samarbete" :size="150" /></template>
    </ModeCountdown>

    <div v-if="store.paused" class="app__pause">
      <p class="app__pause-title">{{ t('facil.paused_title') }}</p>
      <p class="app__pause-sub">{{ t('facil.paused_sub') }}</p>
    </div>

    <!-- Rotationen: väntar / lek (overlay; "Testgrupp X — tryck" visas av entrén) -->
    <RotationScreens station-title="Undersökningen">
      <template #lek><VadArDetLek :role="lekRole" :leader="store.leader" :transport="store.transport()" /></template>
    </RotationScreens>
    <LekStandalone v-if="lekPreview && store.transport()">
      <VadArDetLek :role="lekRole" :leader="store.leader" :transport="store.transport()" />
    </LekStandalone>
    <LjusRemsa />
    <!-- Regis filmer (trailern) över allt, bara i filmens fas -->
    <!-- Incheckningen: "Ta ditt band" medan regi står i incheckningen -->
    <IncheckningScreen station-title="Undersökningen" :side-labels="{ A: ENTRE.sides?.A?.label, B: ENTRE.sides?.B?.label }" />
    <FilmOverlay />
  </div>
</template>

<style scoped>
.app { height: 100vh; padding: clamp(0.5rem, 2vh, 1.2rem); background: var(--color-background); }
.app__live { height: 100%; display: flex; flex-direction: column; gap: 0.6rem; }
.app__timer {
  align-self: center; display: flex; align-items: center; gap: 0.6rem;
  font-family: var(--font-retro); letter-spacing: 0.08em; color: var(--color-primary);
  border: 1px solid var(--color-primary-dim); border-radius: 999px; padding: 0.2rem 1.1rem; background: var(--color-background-2);
}
.app__timer-num { font-size: 1.6rem; color: var(--color-ink-strong); text-shadow: var(--glow-soft); }
.app__timer--warn { border-color: var(--color-danger); color: var(--color-danger); animation: tpulse 0.8s ease-in-out infinite; }
.app__timer--warn .app__timer-num { color: var(--color-danger); }
@keyframes tpulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
.app__split { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
.app__split > * { min-height: 0; }
.app__live > :not(.app__timer) { flex: 1; min-height: 0; }
.app__mute { position: fixed; left: 0.8rem; bottom: 0.8rem; z-index: 300; }
.app__pause { position: fixed; inset: 0; z-index: 350; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.6rem; background: rgba(3, 9, 6, 0.9); text-align: center; }
.app__pause-title { font-size: 2.4rem; letter-spacing: 0.12em; color: var(--color-primary); text-shadow: var(--glow-strong); margin: 0; }
.app__pause-sub { font-family: var(--font-mono); color: var(--color-ink-muted); margin: 0; }
@media (prefers-reduced-motion: reduce) { .app__timer--warn { animation: none; } }
</style>
