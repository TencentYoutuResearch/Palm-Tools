import { explore, replay } from './bfs.mjs'

export function fixture(id, { model, mutation, invariant, normal, boundary }) {
  return {
    version: 1,
    model: id,
    normal: replay(model, normal),
    boundary: replay(model, boundary),
    counterexample: explore(model, mutation).violations.find(result => result.invariant === invariant),
  }
}

export const traceFile = id => new URL(`../traces/${id}.json`, import.meta.url)
