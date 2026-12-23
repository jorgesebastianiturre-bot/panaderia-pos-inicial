'use client';
import { useEffect, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useSesion } from '@/lib/store';
import type { Usuario, Turno } from '@/types';
import toast from 'react-hot-toast';

export function useAppData() {
  const { setUsuario, setTurno, setCargando } = useSesion();
  // Ref para evitar que múltiples recargas simultáneas pisoteen entre sí
  const recargandoRef  = useRef(false);
  const retryTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingRef     = useRef<ReturnType<typeof setInterval> | null>(null);
  const turnoIdRef     = useRef<string | null>(null);

  useEffect(() => {
    const supabase = createClient();
    let canal: ReturnType<typeof supabase.channel> | null = null;

    /**
     * Recarga el turno activo desde la DB.
     * Si la query vuelve vacía y teníamos un turno (posible race condition al cerrar/abrir),
     * esperamos 800ms y volvemos a intentar antes de limpiar el store.
     * Si la query devuelve un turno, actualizamos inmediatamente — sin delays.
     */
    async function recargarTurno(origenEvento = false) {
      // Evitar recargas simultáneas que se pisen
      if (recargandoRef.current) return;
      recargandoRef.current = true;

      try {
        const { data, error } = await supabase
          .from('turnos')
          .select('*, usuarios(nombre, rol)')
          .eq('estado', 'ABIERTO')
          .order('inicio', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (error) {
          // Error de sesión vencida o de red: NO tocar el estado (antes se borraba el turno
          // y la app mostraba "inactivo"). Renovamos la sesión y el próximo ciclo reintenta.
          await supabase.auth.refreshSession();
          await recargarPerfil();
          return;
        }

        if (data) {
          // Turno encontrado: siempre actualizar de inmediato
          // Esto cubre el caso "otro dispositivo abrió turno" → se refleja al instante
          if (retryTimerRef.current) {
            clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
          }
          turnoIdRef.current = data.id;
          setTurno(data as Turno);
        } else if (origenEvento && turnoIdRef.current) {
          // Recibimos un evento realtime pero la query volvió vacía.
          // Puede ser race condition (la DB aún no propagó el estado).
          // Esperar 800ms y verificar una vez más antes de limpiar.
          if (!retryTimerRef.current) {
            retryTimerRef.current = setTimeout(async () => {
              retryTimerRef.current = null;
              const { data: retry } = await supabase
                .from('turnos')
                .select('*, usuarios(nombre, rol)')
                .eq('estado', 'ABIERTO')
                .order('inicio', { ascending: false })
                .limit(1)
                .maybeSingle();
              if (retry) {
                turnoIdRef.current = retry.id;
                setTurno(retry as Turno);
              } else {
                // Confirmado: el turno fue cerrado
                turnoIdRef.current = null;
                setTurno(null);
              }
            }, 800);
          }
        } else {
          // Carga inicial sin turno activo, o cierre confirmado
          turnoIdRef.current = null;
          setTurno(null);
        }
      } finally {
        recargandoRef.current = false;
      }
    }

    /** Carga el perfil si todavía no está (o si se perdió). Devuelve true si hay perfil. */
    async function recargarPerfil(): Promise<boolean> {
      if (useSesion.getState().usuario) return true;
      let { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        const { data: ref } = await supabase.auth.refreshSession();
        user = ref.session?.user ?? null;
      }
      if (!user) return false;
      const { data: perfil } = await supabase
        .from('usuarios').select('*').eq('auth_id', user.id).eq('activo', true).maybeSingle();
      if (!perfil) return false;
      setUsuario(perfil as Usuario);
      return true;
    }

    function iniciarSincronizacion() {
      // Se crea UNA sola vez (antes cada SIGNED_IN duplicaba canal y polling)
      if (!canal) {
        canal = supabase
          .channel('turno-global-watch')
          .on('postgres_changes', { event: '*', schema: 'public', table: 'turnos' },
            () => { recargarTurno(true); })
          .subscribe((status) => { if (status === 'SUBSCRIBED') recargarTurno(false); });
      }
      if (!pollingRef.current) {
        pollingRef.current = setInterval(async () => {
          await recargarPerfil();   // si el perfil se había perdido, se recupera solo
          recargarTurno(false);
        }, 15000);
      }
    }

    async function cargar() {
      setCargando(true);
      // El polling arranca SIEMPRE, aunque el primer intento falle: así se recupera solo
      iniciarSincronizacion();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) { setCargando(false); return; }

      // Intentar cargar el perfil. Si falla (puede ser RLS tardío o red lenta),
      // reintentar una vez después de 1.5 segundos antes de dar error.
      let { data: perfil } = await supabase
        .from('usuarios')
        .select('*')
        .eq('auth_id', user.id)
        .eq('activo', true)
        .single();

      if (!perfil) {
        // Reintento: esperar 1.5s y volver a consultar
        await new Promise((r) => setTimeout(r, 1500));
        const { data: perfil2 } = await supabase
          .from('usuarios')
          .select('*')
          .eq('auth_id', user.id)
          .eq('activo', true)
          .single();
        perfil = perfil2;
      }

      if (!perfil) {
        // Después de dos intentos sigue sin encontrar perfil activo.
        // Puede ser un problema temporal de red o RLS. No cerrar sesión,
        // simplemente dejar cargando=false y el usuario verá "Sin turno activo"
        // pero podrá seguir usando la app. Se reintentará en el próximo polling.
        setCargando(false);
        return;
      }
      setUsuario(perfil as Usuario);

      // Cargar turno inicial (sin lógica de retry — es carga fresca)
      await recargarTurno(false);
      setCargando(false);
    }

    cargar();

    // Detectar cuando el usuario vuelve a la pestaña/app después de estar ausente
    // Esto resuelve el caso "abrí el celular y quedó el estado viejo"
    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        recargarPerfil().then(() => recargarTurno(false));
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // También recargar cuando la ventana recupera el foco (útil en desktop)
    function handleFocus() {
      recargarPerfil().then(() => recargarTurno(false));
    }
    window.addEventListener('focus', handleFocus);

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') { setUsuario(null); setTurno(null); turnoIdRef.current = null; }
      if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') {
        recargarPerfil().then(() => recargarTurno(false));
      }
    });

    return () => {
      canal?.unsubscribe();
      subscription.unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      if (pollingRef.current)    clearInterval(pollingRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
