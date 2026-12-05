import { DataTypes, Op } from 'sequelize'
import sequelize from '../sequelize.js'
import { Articulo } from './Articulo.js'
import { ArticuloVariant } from './ArticuloVariant.js'
import { Sucursal } from './Sucursal.js'
import { Empresa } from './Empresa.js'
import { Colaborador } from './Colaborador.js'

// Precio de una variante para un canal de venta y una sucursal.
// dia = null  -> precio estándar del canal
// dia = 0..6  -> promoción de ese día de la semana
export const ArticuloPrecioCanal = sequelize.define(
    'articulo_precios_canal',
    {
        id: { type: DataTypes.STRING, defaultValue: DataTypes.UUIDV4, primaryKey: true },
        empresa: { type: DataTypes.STRING, allowNull: false },
        sucursal: { type: DataTypes.STRING, allowNull: false },
        articulo: { type: DataTypes.STRING, allowNull: false },
        articulo_variant: { type: DataTypes.STRING, allowNull: false },
        canal: { type: DataTypes.STRING, allowNull: false },
        dia: { type: DataTypes.INTEGER, allowNull: true },
        precio: { type: DataTypes.DOUBLE, allowNull: false },

        createdBy: { type: DataTypes.STRING },
        updatedBy: { type: DataTypes.STRING },
    },
    {
        tableName: 'articulo_precios_canal',
        indexes: [
            {
                name: 'articulo_precios_canal_estandar_unique',
                unique: true,
                fields: ['empresa', 'sucursal', 'articulo_variant', 'canal'],
                where: { dia: null },
            },
            {
                name: 'articulo_precios_canal_dia_unique',
                unique: true,
                fields: ['empresa', 'sucursal', 'articulo_variant', 'canal', 'dia'],
                where: { dia: { [Op.ne]: null } },
            },
            {
                name: 'articulo_precios_canal_lookup',
                fields: ['empresa', 'sucursal', 'articulo_variant'],
            },
        ],
    },
)

Articulo.hasMany(ArticuloPrecioCanal, {
    foreignKey: 'articulo',
    as: 'articulo_precios_canal',
    onDelete: 'RESTRICT',
})
ArticuloPrecioCanal.belongsTo(Articulo, { foreignKey: 'articulo', as: 'articulo1' })

ArticuloVariant.hasMany(ArticuloPrecioCanal, {
    foreignKey: 'articulo_variant',
    as: 'articulo_precios_canal',
    onDelete: 'RESTRICT',
})
ArticuloPrecioCanal.belongsTo(ArticuloVariant, {
    foreignKey: 'articulo_variant',
    as: 'articulo_variant1',
})

Sucursal.hasMany(ArticuloPrecioCanal, {
    foreignKey: 'sucursal',
    as: 'articulo_precios_canal',
    onDelete: 'RESTRICT',
})
ArticuloPrecioCanal.belongsTo(Sucursal, { foreignKey: 'sucursal', as: 'sucursal1' })

Empresa.hasMany(ArticuloPrecioCanal, {
    foreignKey: 'empresa',
    as: 'articulo_precios_canal',
    onDelete: 'RESTRICT',
})
ArticuloPrecioCanal.belongsTo(Empresa, { foreignKey: 'empresa', as: 'empresa1' })

Colaborador.hasMany(ArticuloPrecioCanal, { foreignKey: 'createdBy', onDelete: 'RESTRICT' })
ArticuloPrecioCanal.belongsTo(Colaborador, { foreignKey: 'createdBy', as: 'createdBy1' })
Colaborador.hasMany(ArticuloPrecioCanal, { foreignKey: 'updatedBy', onDelete: 'RESTRICT' })
ArticuloPrecioCanal.belongsTo(Colaborador, { foreignKey: 'updatedBy', as: 'updatedBy1' })
