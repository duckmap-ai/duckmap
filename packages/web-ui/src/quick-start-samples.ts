/**
 * duckmap — Local-first DuckDB spatial analytics & AI map workbench
 * Copyright (c) 2026 DuckMap Contributors
 *
 * SPDX-License-Identifier: MIT
 *
 * This file is part of duckmap and is licensed under the MIT License.
 * See the LICENSE file in the repository root for the full license text.
 *
 * 快速上手向导第 1 步示例门店：8 座全球城市 × 12 家真实门店（6 星巴克 + 6 麦当劳，WGS-84）。
 * Quick Start Tutor Step 1 sample stores: 8 global cities × 12 real stores (6 Starbucks + 6 McDonald's, WGS-84).
 * Source: OpenStreetMap Overpass API & Nominatim (verified 2026-12-29).
 * Dictionary-free by design: imports only the `WebgisKey` type so lazy chunks stay lean.
 */
import type { WebgisKey } from './i18n/keys.js'

export const TUTOR_CITY_IDS = [
  'new-york',
  'shanghai',
  'london',
  'singapore',
  'dubai',
  'sydney',
  'sao-paulo',
  'cape-town',
] as const

export type TutorCityId = (typeof TUTOR_CITY_IDS)[number]

export type TutorStoreBrand = 'Starbucks' | "McDonald's"

export interface TutorSampleStore {
  lng: number
  lat: number
  brand: TutorStoreBrand
  name: string
  core: boolean
}

export interface TutorSampleCity {
  labelKey: WebgisKey
  stores: readonly TutorSampleStore[]
}

export interface TutorSampleFeature {
  type: 'Feature'
  geometry: { type: 'Point'; coordinates: [number, number] }
  properties: {
    id: number
    name: string
    brand: TutorStoreBrand
    city: string
    core: boolean
  }
}

export interface TutorSampleFeatureCollection {
  type: 'FeatureCollection'
  features: TutorSampleFeature[]
}

export const TUTOR_SAMPLE_CITIES: Readonly<Record<TutorCityId, TutorSampleCity>> = {
  'new-york': {
    labelKey: 'tutor.city.new-york',
    stores: [
      { lng: -73.985687, lat: 40.748185, brand: 'Starbucks' as const, name: 'Starbucks · Empire State Building Reserve', core: true },
      { lng: -73.989998, lat: 40.719348, brand: 'Starbucks' as const, name: 'Starbucks · Allen & Delancey', core: true },
      { lng: -74.014134, lat: 40.703277, brand: 'Starbucks' as const, name: 'Starbucks · State St & Pearl St', core: false },
      { lng: -73.984145, lat: 40.774855, brand: 'Starbucks' as const, name: 'Starbucks · 66th & Amsterdam', core: false },
      { lng: -73.952923, lat: 40.759305, brand: 'Starbucks' as const, name: 'Starbucks · Roosevelt Island', core: false },
      { lng: -73.951432, lat: 40.723456, brand: 'Starbucks' as const, name: 'Starbucks · Nassau Ave & Lorimer St', core: false },
      { lng: -73.983947, lat: 40.743128, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 401 Park Ave South', core: true },
      { lng: -73.983750, lat: 40.762234, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 1651 Broadway', core: true },
      { lng: -74.001074, lat: 40.718583, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 262 Canal St', core: false },
      { lng: -73.982511, lat: 40.777896, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 2049 Broadway', core: false },
      { lng: -73.957171, lat: 40.765900, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 1286 1st Ave', core: false },
      { lng: -73.958947, lat: 40.708918, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 267 Broadway (Williamsburg)', core: false },
    ],
  },
  'shanghai': {
    labelKey: 'tutor.city.shanghai',
    stores: [
      { lng: 121.470958, lat: 31.236462, brand: 'Starbucks' as const, name: 'Starbucks · Nanjing Rd Reserve (人民广场臻选)', core: true },
      { lng: 121.510390, lat: 31.234141, brand: 'Starbucks' as const, name: 'Starbucks · 855 Pudong South Rd (浦东南路)', core: true },
      { lng: 121.457908, lat: 31.205516, brand: 'Starbucks' as const, name: 'Starbucks · 212 Zhaojiabang Rd (肇嘉浜路)', core: false },
      { lng: 121.436286, lat: 31.238702, brand: 'Starbucks' as const, name: 'Starbucks · 1042 Changde Rd (常德路)', core: false },
      { lng: 121.489863, lat: 31.204653, brand: 'Starbucks' as const, name: 'Starbucks · Expo UBPA (世博城市最佳实践区)', core: false },
      { lng: 121.487350, lat: 31.256690, brand: 'Starbucks' as const, name: 'Starbucks · 1933 Old Millfun (1933老场坊)', core: false },
      { lng: 121.473495, lat: 31.234323, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 666 Fuzhou Rd (福州路)', core: true },
      { lng: 121.439332, lat: 31.225687, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Jing\'an Wanhangdu Rd (静安万航渡路)', core: true },
      { lng: 121.463471, lat: 31.206671, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 1 Ruijin South Rd (瑞金南路)', core: false },
      { lng: 121.432786, lat: 31.198701, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 2038 Huashan Rd (徐家汇华山路)', core: false },
      { lng: 121.450580, lat: 31.254118, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Shanghai Railway Station (上海火车站)', core: false },
      { lng: 121.506855, lat: 31.263935, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Dalian Rd (大连路)', core: false },
    ],
  },
  'london': {
    labelKey: 'tutor.city.london',
    stores: [
      { lng: -0.121607, lat: 51.512256, brand: 'Starbucks' as const, name: 'Starbucks · 10 Russell St (Covent Garden)', core: true },
      { lng: -0.143845, lat: 51.516053, brand: 'Starbucks' as const, name: 'Starbucks · 33 Cavendish Square', core: true },
      { lng: -0.085314, lat: 51.505425, brand: 'Starbucks' as const, name: 'Starbucks · London Bridge (54 Tooley St)', core: false },
      { lng: -0.143107, lat: 51.494907, brand: 'Starbucks' as const, name: 'Starbucks · Victoria Terminus Place', core: false },
      { lng: -0.163533, lat: 51.522427, brand: 'Starbucks' as const, name: 'Starbucks · Marylebone Melcombe Place', core: false },
      { lng: -0.174362, lat: 51.493567, brand: 'Starbucks' as const, name: 'Starbucks · 19 Old Brompton Rd', core: false },
      { lng: -0.129066, lat: 51.513640, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 84-86 Charing Cross Rd', core: true },
      { lng: -0.086318, lat: 51.510681, brand: 'McDonald\'s' as const, name: 'McDonald\'s · London Monument (55 King William St)', core: true },
      { lng: -0.140453, lat: 51.496653, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 155 Victoria St', core: false },
      { lng: -0.156963, lat: 51.521368, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 122 Baker St', core: false },
      { lng: -0.165824, lat: 51.498295, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 177 Brompton Rd', core: false },
      { lng: -0.108489, lat: 51.533327, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 65-67 Chapel Market (Angel)', core: false },
    ],
  },
  'singapore': {
    labelKey: 'tutor.city.singapore',
    stores: [
      { lng: 103.849795, lat: 1.290098, brand: 'Starbucks' as const, name: 'Starbucks · 25 North Bridge Rd', core: true },
      { lng: 103.832416, lat: 1.306454, brand: 'Starbucks' as const, name: 'Starbucks · Pacific Plaza (9 Scotts Rd)', core: true },
      { lng: 103.845624, lat: 1.275269, brand: 'Starbucks' as const, name: 'Starbucks · 20 Anson Rd (Tanjong Pagar)', core: false },
      { lng: 103.873290, lat: 1.302511, brand: 'Starbucks' as const, name: 'Starbucks · Kallang Wave Mall', core: false },
      { lng: 103.827364, lat: 1.286143, brand: 'Starbucks' as const, name: 'Starbucks · Tiong Bahru Plaza', core: false },
      { lng: 103.844261, lat: 1.319691, brand: 'Starbucks' as const, name: 'Starbucks · 238 Thomson Rd (Novena)', core: false },
      { lng: 103.849549, lat: 1.291665, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Funan (North Bridge Rd)', core: true },
      { lng: 103.855753, lat: 1.299291, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Bugis Junction', core: true },
      { lng: 103.832381, lat: 1.293641, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Great World City', core: false },
      { lng: 103.863951, lat: 1.309793, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 12 Kallang Ave', core: false },
      { lng: 103.843905, lat: 1.316971, brand: 'McDonald\'s' as const, name: 'McDonald\'s · United Square', core: false },
      { lng: 103.827299, lat: 1.319573, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Alocassia (383 Bukit Timah Rd)', core: false },
    ],
  },
  'dubai': {
    labelKey: 'tutor.city.dubai',
    stores: [
      { lng: 55.234919, lat: 25.180516, brand: 'Starbucks' as const, name: 'Starbucks · Al Wasl Rd (Jumeirah)', core: true },
      { lng: 55.137556, lat: 25.080915, brand: 'Starbucks' as const, name: 'Starbucks · The Walk JBR (Al Mamsha St)', core: true },
      { lng: 55.205758, lat: 25.156887, brand: 'Starbucks' as const, name: 'Starbucks · Jumeirah St (Umm Suqeim)', core: false },
      { lng: 55.248395, lat: 25.198790, brand: 'Starbucks' as const, name: 'Starbucks · Al Wasl City Walk', core: false },
      { lng: 55.294348, lat: 25.233941, brand: 'Starbucks' as const, name: 'Starbucks · Park Gate Residences Zabeel', core: false },
      { lng: 55.202107, lat: 25.106602, brand: 'Starbucks' as const, name: 'Starbucks · First Al Khail St (Al Barsha)', core: false },
      { lng: 55.200662, lat: 25.151973, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Jumeirah St', core: true },
      { lng: 55.239411, lat: 25.187170, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Al Wasl (Al Tarad St)', core: true },
      { lng: 55.157211, lat: 25.095322, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Al Sunbolah St (Dubai Internet City)', core: false },
      { lng: 55.208235, lat: 25.118127, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Umm Suqeim St (Al Barsha)', core: false },
      { lng: 55.244144, lat: 25.150253, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Latifa Bint Hamdan St (Al Quoz)', core: false },
      { lng: 55.243884, lat: 25.091888, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Umm Suqeim Rd (Dubai Hills)', core: false },
    ],
  },
  'sydney': {
    labelKey: 'tutor.city.sydney',
    stores: [
      { lng: 151.206616, lat: -33.871880, brand: 'Starbucks' as const, name: 'Starbucks · Queen Victoria Building', core: true },
      { lng: 151.208426, lat: -33.860283, brand: 'Starbucks' as const, name: 'Starbucks · The Rocks', core: true },
      { lng: 151.205491, lat: -33.865207, brand: 'Starbucks' as const, name: 'Starbucks · Wynyard (York St)', core: false },
      { lng: 151.206306, lat: -33.875535, brand: 'Starbucks' as const, name: 'Starbucks · George St & Albion Pl', core: false },
      { lng: 151.205692, lat: -33.879288, brand: 'Starbucks' as const, name: 'Starbucks · Capitol Square (Haymarket)', core: false },
      { lng: 151.199619, lat: -33.884452, brand: 'Starbucks' as const, name: 'Starbucks · 38 Broadway (Ultimo)', core: false },
      { lng: 151.210385, lat: -33.861833, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Circular Quay', core: true },
      { lng: 151.206802, lat: -33.869247, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 377 George St', core: true },
      { lng: 151.203015, lat: -33.877925, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Darling Square (9 Little Pier St)', core: false },
      { lng: 151.202503, lat: -33.883727, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 863 George St (Central)', core: false },
      { lng: 151.223531, lat: -33.873634, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Kings Cross (Earl Pl)', core: false },
      { lng: 151.203355, lat: -33.906042, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Green Square (305a Botany Rd)', core: false },
    ],
  },
  'sao-paulo': {
    labelKey: 'tutor.city.sao-paulo',
    stores: [
      { lng: -46.653016, lat: -23.565918, brand: 'Starbucks' as const, name: 'Starbucks · 1054 Alameda Santos (Paulista)', core: true },
      { lng: -46.676517, lat: -23.582421, brand: 'Starbucks' as const, name: 'Starbucks · Itaim Bibi (Rua Jesuíno Arruda)', core: true },
      { lng: -46.635243, lat: -23.554361, brand: 'Starbucks' as const, name: 'Starbucks · Praça da Liberdade', core: false },
      { lng: -46.657735, lat: -23.542623, brand: 'Starbucks' as const, name: 'Starbucks · Shopping Pátio Higienópolis', core: false },
      { lng: -46.637310, lat: -23.598855, brand: 'Starbucks' as const, name: 'Starbucks · Shopping Metrô Santa Cruz', core: false },
      { lng: -46.676637, lat: -23.599895, brand: 'Starbucks' as const, name: 'Starbucks · Vila Olímpia (Rua Casa do Ator)', core: false },
      { lng: -46.654602, lat: -23.564418, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 734 Rua Pamplona (Jardins)', core: true },
      { lng: -46.689682, lat: -23.572392, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 1721 Av. Brigadeiro Faria Lima', core: true },
      { lng: -46.633296, lat: -23.544678, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Ladeira Porto Geral (Centro)', core: false },
      { lng: -46.631392, lat: -23.573164, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 879 Av. da Aclimação', core: false },
      { lng: -46.692081, lat: -23.545780, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Rua Heitor Penteado (Sumarezinho)', core: false },
      { lng: -46.619423, lat: -23.589623, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Ipiranga', core: false },
    ],
  },
  'cape-town': {
    labelKey: 'tutor.city.cape-town',
    stores: [
      { lng: 18.420166, lat: -33.903733, brand: 'Starbucks' as const, name: 'Starbucks · V&A Waterfront (Victoria Wharf)', core: true },
      { lng: 18.423439, lat: -33.916536, brand: 'Starbucks' as const, name: 'Starbucks · Lower Bree St (City Bowl)', core: true },
      { lng: 18.470055, lat: -33.962212, brand: 'Starbucks' as const, name: 'Starbucks · Rondebosch (Riverside Centre)', core: false },
      { lng: 18.463230, lat: -33.980517, brand: 'Starbucks' as const, name: 'Starbucks · Cavendish Square (Claremont)', core: false },
      { lng: 18.470108, lat: -34.107954, brand: 'Starbucks' as const, name: 'Starbucks · Muizenberg (Beach Rd)', core: false },
      { lng: 18.489100, lat: -33.821410, brand: 'Starbucks' as const, name: 'Starbucks · Table View (Bayside Mall)', core: false },
      { lng: 18.389780, lat: -33.915954, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Sea Point', core: true },
      { lng: 18.468186, lat: -33.942056, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Observatory (Main Rd)', core: true },
      { lng: 18.481236, lat: -33.914860, brand: 'McDonald\'s' as const, name: 'McDonald\'s · 1 Koeberg Rd (Maitland)', core: false },
      { lng: 18.509789, lat: -33.932927, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Pinelands (Forest Dr)', core: false },
      { lng: 18.539890, lat: -33.959475, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Vangate Mall (Athlone)', core: false },
      { lng: 18.549413, lat: -33.926232, brand: 'McDonald\'s' as const, name: 'McDonald\'s · Viking Way (Epping)', core: false },
    ],
  },
}

/** 按界面语言选择第 1 步默认城市：中文 → 上海，英文 → 纽约。 / Pick the Step 1 default city for the UI locale: zh -> Shanghai, en -> New York. */
export function defaultTutorCityForLocale(locale: 'zh' | 'en'): TutorCityId {
  return locale === 'zh' ? 'shanghai' : 'new-york'
}

/** 构建指定城市的 GeoJSON FeatureCollection（每个门店一个点要素）。 / Build the GeoJSON FeatureCollection for a city (one point feature per store). */
export function buildTutorSampleFeatureCollection(
  cityId: TutorCityId,
  cityLabel: string,
): TutorSampleFeatureCollection {
  const city = TUTOR_SAMPLE_CITIES[cityId]
  return {
    type: 'FeatureCollection',
    features: city.stores.map((store, index) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [store.lng, store.lat] },
      properties: {
        id: index + 1,
        name: store.name,
        brand: store.brand,
        city: cityLabel,
        core: store.core,
      },
    })),
  }
}

/** 计算指定城市门店样本的 WGS-84 外包框 [minLng, minLat, maxLng, maxLat]。 / Compute the WGS-84 bbox [minLng, minLat, maxLng, maxLat] for a city sample. */
export function computeTutorSampleBbox(cityId: TutorCityId): [number, number, number, number] {
  const { stores } = TUTOR_SAMPLE_CITIES[cityId]
  if (stores.length === 0) return [0, 0, 0, 0]
  let minLng = Infinity
  let minLat = Infinity
  let maxLng = -Infinity
  let maxLat = -Infinity
  for (const store of stores) {
    if (store.lng < minLng) minLng = store.lng
    if (store.lat < minLat) minLat = store.lat
    if (store.lng > maxLng) maxLng = store.lng
    if (store.lat > maxLat) maxLat = store.lat
  }
  return [minLng, minLat, maxLng, maxLat]
}
