/**
 * Mikroskoplampan (Josef 2026-12-01): Dino-Liten lyser bara när kameran är öppen, och kameran öppnades
 * först av Mikroskopbordet i skarpt läge. Då var mikroskopet släckt under labbets rollgenomgång, och
 * grupperna fastnade där ("Lägg provet under mikroskopet …"). useMikroskopLampa håller kameran öppen i
 * bakgrunden (ingen bild visas) så länge `pa()` är sant, så att lampan lyser från rollgenomgången efter
 * three.js-filmen. Mikroskopbordets egen vy (Microscope.vue) tar sedan över; strömmen här släpps först
 * några sekunder efter avmontering, så att lampan inte blinkar till i övergången till skarpt.
 */
import { onBeforeUnmount, watch } from 'vue'
import { config } from '@/config'

/** Släpp kameran så här länge efter att lampan inte behövs (överlapp med Mikroskopbordets vy). */
const SLAPP_MS = 4000

function valjDinoLite(devices: MediaDeviceInfo[]): string | undefined {
  const needle = config.cameraLabel.toLowerCase()
  const kameror = devices.filter((d) => d.kind === 'videoinput')
  return (kameror.find((d) => d.label.toLowerCase().includes(needle)) ?? kameror[0])?.deviceId
}

export function useMikroskopLampa(pa: () => boolean): void {
  let stream: MediaStream | null = null
  let oppnar = false
  let slapp: ReturnType<typeof setTimeout> | null = null
  let borta = false

  function stang(): void {
    stream?.getTracks().forEach((tr) => tr.stop())
    stream = null
  }

  async function oppna(): Promise<void> {
    if (stream || oppnar || !navigator.mediaDevices?.getUserMedia) return
    oppnar = true
    try {
      // Rätt kamera: namnen syns först när vi har behörighet, så öppna en gång och välj om vid behov.
      let s = await navigator.mediaDevices.getUserMedia({ audio: false, video: true })
      const vill = valjDinoLite(await navigator.mediaDevices.enumerateDevices())
      const har = s.getVideoTracks()[0]?.getSettings().deviceId
      if (vill && vill !== har) {
        s.getTracks().forEach((tr) => tr.stop())
        s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: vill } } })
      }
      if (borta || !pa()) s.getTracks().forEach((tr) => tr.stop())
      else stream = s
    } catch {
      /* ingen kamera (pilot/testbrowser) — Mikroskopbordet visar själv felet */
    } finally {
      oppnar = false
    }
  }

  watch(
    pa,
    (p) => {
      if (slapp) clearTimeout(slapp)
      slapp = null
      if (p) void oppna()
      else stang()
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    borta = true
    if (slapp) clearTimeout(slapp)
    if (stream) slapp = setTimeout(stang, SLAPP_MS)
  })
}
