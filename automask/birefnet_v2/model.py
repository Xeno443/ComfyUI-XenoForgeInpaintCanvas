"""BiRefNet-V2 (inference) for the auto-mask bar.

From https://huggingface.co/ZhengPeng7/BiRefNet-V2-DIS5K (modeling / configuration
files, MIT, see LICENSE), as vendored in ForgeNeo-inpaintAutoMask. Changes:
  - the DINOv3 backbone comes from ./dinov3.py (extract of timm) instead of
    timm.create_model - no timm >= 1.0.23 needed (plan.md 3.5);
  - plain nn.Module / config object instead of transformers' PreTrainedModel /
    PreTrainedConfig (weights are loaded with load_state_dict);
  - InwardReferenceModule / Decoder: unchanged.
Usage: pred = model(x)[-1].sigmoid()  # x: B x 3 x H x W, ImageNet-normalized
"""
import torch
import torch.nn as nn
import torch.nn.functional as F

from .blocks import (
    DEC_BLK_REGISTRY, LAT_BLK_REGISTRY, SGG_REGISTRY, SimpleConvs, build_or, get_patch_channels, image2patches,
)
from .dinov3 import CONFIGS as DINO_V3_CONFIGS, DinoV3Features

# Channels of the four DINOv3 feature maps that enter the decoder, per backbone key.
DINO_V3_LATERAL_CHANNELS = {
    'dino_v3_7b': [4096] * 4, 'dino_v3_h_plus': [1280] * 4, 'dino_v3_l': [1024] * 4,
    'dino_v3_b': [768] * 4, 'dino_v3_s_plus': [384] * 4, 'dino_v3_s': [384] * 4,
}


class BiRefNetV2Config:
    """The settings of config.json that building the network and its inference
    read (defaults as upstream). Unknown keys of config.json are ignored."""

    def __init__(
        self,
        bb='dino_v3_l',
        size=(1024, 1024),
        ir_size=None,
        ms_supervision=True,
        out_ref='gradient',
        or_gradient=None,
        dec_ipt=True,
        dec_ipt_split=True,
        dec_ipt_overlap=0.2,
        ir_patch_layout='s2d',
        dec_ipt_compress=64,
        inward_ref_channels=(96, 96, 96, 96, 96),
        use_SGG=True,
        sgg_blk='SemanticallyGuidedGateWindowAttn',
        sgg_window_size=16,
        sgg_blk_stage4='SemanticallyGuidedGateConv',
        dec_blk='BasicDecBlkDualBranch',
        squeeze_block='BasicDecBlk_x1',
        transformer_block='LKABlock',
        dual_branch_use_boundary=True,
        dual_branch_use_context=True,
        norm='LN',
        act='GELU',
        lat_blk='BasicLatBlk',
        dec_channels_inter=64,
        **_unused,
    ):
        if bb not in DINO_V3_CONFIGS:
            raise ValueError(f'unsupported backbone {bb!r} (supported: {", ".join(DINO_V3_CONFIGS)})')
        if ir_patch_layout == 'grid_split' and dec_ipt_overlap != 0:
            raise ValueError('grid_split IR layout requires dec_ipt_overlap=0')
        self.bb = bb
        self.size = list(size)
        self.ir_size = list(size if ir_size is None else ir_size)
        for name, value in (('size', self.size), ('ir_size', self.ir_size)):
            if len(value) != 2 or value[0] % 32 or value[1] % 32:
                raise ValueError(f'{name}={value} must be (W, H) with both divisible by 32')
        self.ms_supervision = ms_supervision
        self.out_ref = out_ref
        self.or_gradient = dict(or_gradient) if or_gradient is not None else {
            'feature_block': 'sepconv', 'inject': True, 'hidden_channels': 16}
        self.dec_ipt = dec_ipt
        self.dec_ipt_split = dec_ipt_split
        self.dec_ipt_overlap = dec_ipt_overlap
        self.ir_patch_layout = ir_patch_layout
        self.dec_ipt_compress = dec_ipt_compress
        self.inward_ref_channels = list(inward_ref_channels) if inward_ref_channels is not None else None
        self.use_SGG = use_SGG
        self.sgg_blk = sgg_blk
        self.sgg_window_size = sgg_window_size
        self.sgg_blk_stage4 = sgg_blk_stage4
        self.dec_blk = dec_blk
        self.squeeze_block = squeeze_block
        self.transformer_block = transformer_block
        self.dual_branch_use_boundary = dual_branch_use_boundary
        self.dual_branch_use_context = dual_branch_use_context
        self.norm = norm
        self.act = act
        self.lat_blk = lat_blk
        self.dec_channels_inter = dec_channels_inter

    @property
    def lateral_channels_in_collection(self):
        return DINO_V3_LATERAL_CHANNELS[self.bb]


class InwardReferenceModule(nn.Module):
    def __init__(self, ipt_blk, gate=None, use_gate=False):
        super().__init__()
        self.ipt_blk = ipt_blk
        self.gate = gate
        self.use_gate = use_gate

    def forward(self, patches_or_features, target_size, semantic_features=None):
        if patches_or_features.shape[-2:] != tuple(target_size):
            patches_or_features = F.interpolate(patches_or_features, size=target_size, mode='bilinear', align_corners=True)
        inward_ref = self.ipt_blk(patches_or_features)
        if self.use_gate and self.gate is not None:
            inward_ref = self.gate(semantic_features, inward_ref)
        return inward_ref


class Decoder(nn.Module):
    def __init__(self, channels, config):
        super().__init__()
        self.config = config
        DecoderBlock = DEC_BLK_REGISTRY[config.dec_blk]
        LateralBlock = LAT_BLK_REGISTRY[config.lat_blk]

        # DINOv3 features are single-scale: the pyramid necks map them to these decoder input channels.
        self.manually_controlled_decoder_in_channels = [1536, 768, 384, 192]
        self.pyramid_necks = nn.ModuleList([
            LateralBlock(channels[i], self.manually_controlled_decoder_in_channels[i])
            for i in range(4)
        ])

        if config.dec_ipt:
            self.split = config.dec_ipt_split
            self.overlap = config.dec_ipt_overlap
            self.ipt_transformation = {
                's2d': 'b c (h hg) (w wg) -> b (c hg wg) h w',
                'grid_split': 'b c (hg h) (wg w) -> b (c hg wg) h w',
            }[config.ir_patch_layout]
            ic = 64
            if self.split:
                ks_values = [32, 16, 8, 4, 1]  # patch sizes for each stage
                ipt_blk_in_channels = [get_patch_channels(3, ks, ks, self.overlap) for ks in ks_values]
            else:
                ipt_blk_in_channels = [3] * 5
            _ipt_ref = self.manually_controlled_decoder_in_channels
            ipt_blk_out_channels = [
                (round(_ipt_ref[min(i, 3)] * v) if isinstance(v, float) else v)
                for i, v in enumerate(config.inward_ref_channels)
            ]
        else:
            self.split = None
            self.overlap = 0
            ipt_blk_out_channels = None

        bb_neck_out_channels = list(self.manually_controlled_decoder_in_channels)
        dec_blk_out_channels = bb_neck_out_channels[1:] + [bb_neck_out_channels[-1] // 2]

        if config.dec_ipt:
            dec_blk_in_channels = [bb_neck_out_channels[i] + ipt_blk_out_channels[i] for i in range(len(bb_neck_out_channels))]

            ipt_blks = [
                SimpleConvs(
                    ipt_blk_in_channels[i], ipt_blk_out_channels[i],
                    inter_channels=ic, compress_dim=config.dec_ipt_compress, config=config)
                if ipt_blk_out_channels[i] > 0 else None
                for i in range(5)
            ]

            if config.use_SGG:
                SGG_cls = SGG_REGISTRY[config.sgg_blk]
                SGG_stage4 = SGG_REGISTRY[config.sgg_blk_stage4]
                gates_semantic_channels = bb_neck_out_channels + [dec_blk_out_channels[3]]
                gates = [
                    (SGG_cls if i < 4 else SGG_stage4)(
                        semantic_channels=gates_semantic_channels[i], high_freq_channels=ipt_blk_out_channels[i],
                        config=config)
                    if ipt_blk_out_channels[i] > 0 else None
                    for i in range(5)
                ]
            else:
                gates = [None] * 5

            self.inward_refs = nn.ModuleDict({
                str(i): InwardReferenceModule(ipt_blks[i], gates[i], config.use_SGG)
                for i in range(5) if ipt_blk_out_channels[i] > 0
            })
        else:
            dec_blk_in_channels = bb_neck_out_channels.copy()

        self.decoder_blocks = nn.ModuleList([
            DecoderBlock(dec_blk_in_channels[i], dec_blk_out_channels[i], config=config)
            for i in range(4)
        ])

        in_ch_out = dec_blk_out_channels[3] + (ipt_blk_out_channels[4] if config.dec_ipt else 0)
        self.conv_out1 = nn.Sequential(nn.Conv2d(in_ch_out, 1, 1, 1, 0))

        if config.ms_supervision:
            # Training-only multi-scale heads, kept so that the released state dicts load without unexpected keys.
            self.conv_ms_spvns = nn.ModuleList([
                nn.Conv2d(dec_blk_out_channels[i], 1, 1, 1, 0)
                for i in range(3)
            ])

        self.or_module = build_or(
            config.out_ref if config.ms_supervision else None,
            stage_channels=dec_blk_out_channels[:3],
            config=config,
        )

    def forward(self, features):
        x, x1, x2, x3, x4 = features

        feature_list = [x4, x3, x2, x1]
        size_templates = [(x.shape[2] // (2 ** i), x.shape[3] // (2 ** i)) for i in (5, 4, 3, 2)]

        for i in range(4):
            feature_list[i] = F.interpolate(feature_list[i], size=size_templates[i], mode='bilinear', align_corners=True)
            feature_list[i] = self.pyramid_necks[i](feature_list[i])

        prev_output = None

        for stage_idx in range(3):
            curr_feat = feature_list[stage_idx]

            if prev_output is not None:
                upsampled = F.interpolate(prev_output, size=curr_feat.shape[2:], mode='bilinear', align_corners=True)
                curr_feat = upsampled + curr_feat

            if self.config.dec_ipt and str(stage_idx) in self.inward_refs:
                patches_batch = image2patches(x, patch_ref=curr_feat, transformation=self.ipt_transformation, overlap=self.overlap) if self.split else x
                inward_ref = self.inward_refs[str(stage_idx)](patches_batch, curr_feat.shape[2:], curr_feat)
                curr_feat = torch.cat((curr_feat, inward_ref), 1)

            curr_output = self.decoder_blocks[stage_idx](curr_feat)

            if self.or_module is not None:
                curr_output = self.or_module.forward_stage(stage_idx, curr_output)

            prev_output = curr_output

        # Stage 3 (x1 resolution)
        curr_feat = feature_list[3]
        upsampled = F.interpolate(prev_output, size=curr_feat.shape[2:], mode='bilinear', align_corners=True)
        curr_feat = upsampled + curr_feat

        if self.config.dec_ipt and '3' in self.inward_refs:
            patches_batch = image2patches(x, patch_ref=curr_feat, transformation=self.ipt_transformation, overlap=self.overlap) if self.split else x
            inward_ref = self.inward_refs['3'](patches_batch, curr_feat.shape[2:], curr_feat)
            curr_feat = torch.cat((curr_feat, inward_ref), 1)

        curr_output = self.decoder_blocks[3](curr_feat)

        curr_output = F.interpolate(curr_output, size=x.shape[2:], mode='bilinear', align_corners=True)

        if self.config.dec_ipt and '4' in self.inward_refs:
            patches_batch = image2patches(x, patch_ref=curr_output, transformation=self.ipt_transformation, overlap=self.overlap) if self.split else x
            inward_ref = self.inward_refs['4'](patches_batch, x.shape[2:], curr_output)
            curr_output = torch.cat((curr_output, inward_ref), 1)

        p1_out = self.conv_out1(curr_output)
        return [p1_out]


class BiRefNetV2(nn.Module):
    def __init__(self, config):
        super().__init__()
        self.config = config
        self.bb = DinoV3Features(config.bb)

        channels = config.lateral_channels_in_collection

        if config.squeeze_block:
            squeeze_cls_name = config.squeeze_block.split('_x')[0]
            squeeze_cls = DEC_BLK_REGISTRY[squeeze_cls_name]
            squeeze_num = int(config.squeeze_block.split('_x')[1])
            kwargs = {'aspp': True} if squeeze_cls_name == 'BasicDecBlk' else {}
            self.squeeze_module = nn.Sequential(*[
                squeeze_cls(channels[0], channels[0], config=config, **kwargs)
                for _ in range(squeeze_num)
            ])

        self.decoder = Decoder(channels, config)

    @staticmethod
    def _resize_to(t, size_wh):
        # config sizes are (W, H); tensor / F.interpolate use (H, W).
        target_hw = (size_wh[1], size_wh[0])
        if tuple(t.shape[-2:]) == target_hw:
            return t
        return F.interpolate(t, size=target_hw, mode='bilinear', align_corners=True)

    def forward(self, x):
        """x: B x 3 x H x W, ImageNet-normalized; resized internally to config.size (backbone) and config.ir_size
        (decoder). Returns a list whose last item is the float32 B x 1 x ir_size[1] x ir_size[0] logit map.
        On CUDA the network runs under bfloat16 autocast, the precision it was trained and evaluated in."""
        if x.dtype == torch.float16 or self.decoder.conv_out1[0].weight.dtype == torch.float16:
            raise TypeError('BiRefNet-V2 gives NaN outputs in float16 (model.half()): keep the model and its input '
                            'in float32, it runs under bfloat16 autocast by itself')
        with torch.autocast(device_type='cuda', dtype=torch.bfloat16, enabled=x.is_cuda):
            x_bb = self._resize_to(x, self.config.size)
            x_ir = self._resize_to(x, self.config.ir_size)

            x1, x2, x3, x4 = self.bb(x_bb)

            if self.config.squeeze_block:
                x4 = self.squeeze_module(x4)

            preds = self.decoder([x_ir, x1, x2, x3, x4])
        return [pred.float() for pred in preds]
