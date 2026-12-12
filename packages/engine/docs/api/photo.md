# engine.photo — photo(opts?: PhotoOptions)

Photo mode (photo() module)

- Options `PhotoOptions` (also includes the fields of PhotoTakeOptions):
  - `maxAlbum?: number` (experimental) How many photos the album keeps at most, default 50
  - `scale?: number` Resolution multiplier, default 1.6
  - `shadowMapSize?: number` Shadow resolution (pixels), default 4096
  - `bloom?: boolean | null` Bloom for the shot: null (default) keeps what the game's post has; true / false forces it for that shot only
  - `quality?: number` Image quality 0–1
  - `format?: string` Image format, e.g. 'image/jpeg'

## Methods and properties
- `photo.take(opts?: PhotoTakeOptions) → PhotoShot` — Capture a photo now without checks. Gameplay takes photos through the op: engine.ops.run('photo.take') (checks canTake, logged)
- `photo.addCamera(opts?: { position?, lookAt?, fov? }) → CameraHandle` — Photo mode's camera: a shot rig above the game's cameras (priority 200, recipe 07), starting where the camera is unless position / lookAt / fov are given. A second call replaces the first. h.rig.set({ position, lookAt, fov }) moves it; h.remove() gives the view back
- `photo.subject() → { name, kind, distance } | null` — (experimental) What is in the middle of the frame (NPC, entity, named object, vegetation), null if nothing; this is the subject of take()
- Properties:
  - `album: PhotoShot[]` Album (newest first)
  - `canTake: () => boolean | string` The op photo.take's can: return true, or false / a reason string to refuse (e.g. () => engine.inventory.of().has('film') // 'noFilm')
