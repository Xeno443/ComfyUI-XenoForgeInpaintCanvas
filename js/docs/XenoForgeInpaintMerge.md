# Inpaint Merge

Puts the sampled area from **Inpaint Prepare** back into the original image:
scales it back to the area's size and blends it in with the soft mask
(`blend_mode` / `blend_pixels` on Prepare). Pixels outside the area stay
exactly as they were - no VAE round trip there.

## Wiring

| Input | From |
|---|---|
| `merge_data` | Inpaint Prepare `merge_data` |
| `image` | VAE Decode |

The output `image` is the full-size result, e.g. for Inpaint Result and
Save Image.

A batch of results gives a batch of full images.
