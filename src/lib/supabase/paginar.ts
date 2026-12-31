// Trae TODAS las filas de una tabla.
// Supabase devuelve como máximo 1000 filas por consulta: al pasar de 1000 clientes o productos,
// los últimos (por orden alfabético) desaparecían de las pantallas. Esta función pide de a 1000
// hasta traer todo.
export async function cargarTodo(
  supabase: any,
  tabla: string,
  columnas = '*',
  soloActivos = false,
): Promise<{ data: any[]; error: any }> {
  const TAM = 1000;
  const todo: any[] = [];
  for (let desde = 0; ; desde += TAM) {
    let q = supabase.from(tabla).select(columnas);
    if (soloActivos) q = q.eq('activo', true);
    const { data, error } = await q.order('nombre').order('id').range(desde, desde + TAM - 1);
    if (error) return { data: todo, error };
    todo.push(...(data ?? []));
    if (!data || data.length < TAM) break;
  }
  return { data: todo, error: null };
}
