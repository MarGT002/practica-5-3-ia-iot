/**
 * Adaptador de comandos: traduce un NOMBRE del catálogo (p. ej. 'AVANZAR') a la llamada REST real.
 * El controlador solo conoce la interfaz { send(nombre, opts) -> Promise<{status, body}> }.
 *
 * Para integrarlo en CONTROL basta con crear otro adaptador sobre su propio cliente (Api.movimiento)
 * — no se duplican contratos ni rutas.
 */
export class RestCommandAdapter {
  #api; #vehicleId; #ids = new Map();

  constructor(api) { this.#api = api; }

  /** Fija unidad y catálogo; solo se aceptan comandos activos que existen en el catálogo real. */
  configure(vehicleId, catalog) {
    this.#vehicleId = vehicleId;
    this.#ids = new Map(catalog.filter((c) => c.activo).map((c) => [c.nombre, c.id]));
  }

  get names() { return [...this.#ids.keys()]; }

  async send(name, { keepalive = false } = {}) {
    const id = this.#ids.get(name);
    if (!this.#vehicleId || !id) throw new Error(`Comando ${name} no disponible en el catálogo`);
    return this.#api.movimiento(this.#vehicleId, id, { keepalive });
  }
}
